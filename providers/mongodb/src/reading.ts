/**
 * The documents a command's cursor answers, read from the server as they are asked for.
 *
 * Two documents of one collection need not share keys, and a result states its columns before its first row. So the
 * first documents are read before the command is answered, about as many as a result holds of its rows at once, and
 * their keys are its columns. Where they are all there are, the answer is whole. Otherwise the cursor stays open, each
 * further read goes on where the one before stopped, and a document adds the keys that none before it had
 * (`RowBatch.newColumns`).
 *
 * THE DRIVER HOLDS A WHOLE REPLY of the server until its last document was taken, with an index of every document it
 * handed over, and the server sends up to 16 MiB in one unless it is asked for fewer documents. So each reply is asked
 * for a number of documents, by what those in the one before it took of the driver: about 1 MiB of them while little of
 * the result was read, for one that waits for its reader holds what the driver does, and up to 4 MiB once as much was
 * read, for each reply is a round trip to a server that may be far.
 *
 * Closing the cursor undoes nothing of a pipeline that writes: `$out` and `$merge` stand last in it and have written
 * before the server's first reply.
 */
import {
  BATCH_MAX_BYTES,
  type Column,
  ROW_QUEUE_BYTES,
  ROW_QUEUE_ROWS,
  type RowReader,
} from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import type { BSONSerializeOptions } from "mongodb";
import * as mongodbDriver from "mongodb";
import { mapMongoError } from "./map-error";
import { documentCells, type DocumentRow } from "./rows";
import { serializeMongoDocument } from "./values";

/**
 * The documents the first reply is asked for, whose size nobody knows yet: the server's own number where a command
 * names none, so one that answers no more takes a single reply.
 */
const FIRST_REPLY_DOCUMENTS = 101;

/** What a later reply may take in the driver however little of the result was read, and however much. */
const REPLY_BYTES = BATCH_MAX_BYTES;
const REPLY_MAX_BYTES = 4 * BATCH_MAX_BYTES;

/**
 * What the driver's index of a document it handed over takes beside the document's bytes, and more for each of its
 * members, until the reply's last one was taken (MEASURED 2026-12-28 with mongodb 7.10.0 under Node.js 24.24: 873 bytes
 * for a document of one member, 1,576 for nine and 10,708 for 101; less under Bun. mongodb 8.0.0 beside it took the
 * same to within 6 bytes).
 */
const INDEX_BYTES = 800;
const INDEX_MEMBER_BYTES = 100;

/** What a cell takes in its row whatever it holds, one that its document lacks too. */
const CELL_BYTES = 8;

/** The option a cursor is opened with that `readDocuments` reads: it answers each document as its own BSON bytes. */
export const RAW_DOCUMENTS = Object.freeze({ raw: true });

/** The part of a cursor its documents are read through, one opened with `RAW_DOCUMENTS`. */
export interface DocumentCursor {
  batchSize(size: number): unknown;
  /** How many documents of the last reply were not taken yet. */
  bufferedCount(): number;
  next(): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * Asks for `documents` in each later reply of `cursor`. The driver's `batchSize` takes a number only before the first
 * reply; it reads the number from the cursor's options at every reply, where its own cursor of a `find` lowers it too
 * for the last documents of a limit. Its types leave those options out, so `tests/integration/replies.test.ts` holds
 * the real driver to it.
 */
function askLaterRepliesFor(cursor: DocumentCursor, documents: number): void {
  const { cursorOptions } = cursor as unknown as { readonly cursorOptions: { batchSize?: number } };
  cursorOptions.batchSize = documents;
}

/** What a cursor's first documents tell: every document, or the columns of the first ones and what reads them all. */
export type DocumentsRead =
  { readonly rows: DocumentRow[] } | { readonly fields: string[]; readonly reader: RowReader };

/**
 * Reads the first documents of `cursor`, which is closed where they are all, or where it failed. Each is decoded with
 * `options`, those of its collection, as the driver decodes one it does not hand over as bytes.
 */
export async function readDocuments(cursor: DocumentCursor, options: BSONSerializeOptions): Promise<DocumentsRead> {
  const decoding = { ...options, raw: false, validation: { utf8: options.enableUtf8Validation !== false } };
  cursor.batchSize(FIRST_REPLY_DOCUMENTS);
  /** The keys the documents had so far, first seen first: the place of each is its column's. */
  const keys = new Set<string>();
  /** The documents taken of the reply the driver holds, and what they take in it. */
  let taken = { documents: 0, bytes: 0 };
  /** The bytes of every document so far. */
  let readBytes = 0;

  /** The next document, decoded, and how many bytes it was, or null after the last one. */
  async function nextDocument(): Promise<{ readonly row: DocumentRow; readonly bytes: number } | null> {
    if (taken.documents > 0 && cursor.bufferedCount() === 0) {
      const mayTake = Math.min(Math.max(readBytes, REPLY_BYTES), REPLY_MAX_BYTES);
      askLaterRepliesFor(cursor, Math.max(Math.floor((mayTake * taken.documents) / taken.bytes), 1));
      taken = { documents: 0, bytes: 0 };
    }
    const document = (await cursor.next()) as Uint8Array | null;
    if (document === null) return null;
    const bytes = document.byteLength;
    const row = serializeMongoDocument(mongodbDriver.BSON.deserialize(document, decoding));
    taken.documents += 1;
    taken.bytes += bytes + INDEX_BYTES + Object.keys(row).length * INDEX_MEMBER_BYTES;
    readBytes += bytes;
    return { row, bytes };
  }

  /** The next documents, as many as take what may be held of a result's rows at once, and whether they are the last. */
  async function next(): Promise<{ readonly rows: DocumentRow[]; readonly done: boolean }> {
    const rows: DocumentRow[] = [];
    let bytes = 0;
    while (rows.length < ROW_QUEUE_ROWS && bytes + rows.length * keys.size * CELL_BYTES < ROW_QUEUE_BYTES) {
      // oxlint-disable-next-line no-await-in-loop -- a cursor yields its documents one after another.
      const document = await nextDocument();
      if (document === null) return { rows, done: true };
      for (const key of Object.keys(document.row)) keys.add(key);
      bytes += document.bytes;
      rows.push(document.row);
    }
    return { rows, done: false };
  }

  let first: Awaited<ReturnType<typeof next>> | undefined;
  try {
    first = await next();
  } finally {
    if (first?.done !== false) await cursor.close();
  }
  if (first.done) return { rows: first.rows };

  const fields = uniqueFieldNames([...keys]);
  let names = fields;
  let unread: typeof first | undefined = first;
  let count = 0;
  let ended = false;
  /** The columns of the keys that came since `names`, an empty key named and none like an earlier column. */
  const broughtColumns = (): Column[] => {
    const known = names.length;
    if (known === keys.size) return [];
    names = uniqueFieldNames([...names, ...[...keys].slice(known)]);
    return names.slice(known).map((name) => ({ name }));
  };
  return {
    fields,
    reader: {
      async read() {
        try {
          const { rows, done } = unread ?? (await next());
          unread = undefined;
          count += rows.length;
          ended = done;
          const newColumns = broughtColumns();
          const all = [...keys];
          return {
            rows: rows.map((row) => documentCells(row, all)),
            done,
            ...(newColumns.length > 0 && { newColumns }),
          };
        } catch (error) {
          throw mapMongoError(error);
        }
      },
      async close() {
        await cursor.close();
        if (ended) return { rowCount: count };
      },
    },
  };
}
