/**
 * The documents a command's cursor answers, read from the server as they are asked for.
 *
 * Two documents of one collection need not share keys, and a result states its columns before its first row. So the
 * first documents are read before the command is answered, about as many as a result holds of its rows at once, and
 * their keys are its columns. Where they are all there are, the answer is whole. Otherwise the cursor stays open, each
 * further read goes on where the one before stopped, and a document adds the keys that none before it had
 * (`RowBatch.newColumns`).
 *
 * Closing the cursor undoes nothing of a pipeline that writes: `$out` and `$merge` stand last in it and have written
 * before the server's first reply.
 */
import {
  type Column,
  encodedRowBytes,
  ROW_QUEUE_BYTES,
  ROW_QUEUE_ROWS,
  type RowReader,
} from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import type { Document } from "mongodb";
import { mapMongoError } from "./map-error";
import { documentCells, type DocumentRow } from "./rows";
import { serializeMongoDocument } from "./values";

/**
 * The most documents one reply of the server is asked for, which holds it to 16 MiB of them in any case. The driver
 * indexes every member of a reply's documents while it hands them on, so a full reply of small ones takes several times
 * its size.
 */
const REPLY_DOCUMENTS = 2_000;

/** What a cell takes in its row whatever it holds, one that its document lacks too. */
const CELL_BYTES = 8;

/** The part of a cursor its documents are read through. */
export interface DocumentCursor {
  batchSize(size: number): unknown;
  next(): Promise<Document | null>;
  close(): Promise<void>;
}

/** What a cursor's first documents tell: every document, or the columns of the first ones and what reads them all. */
export type DocumentsRead =
  { readonly rows: DocumentRow[] } | { readonly fields: string[]; readonly reader: RowReader };

/** Reads the first documents of `cursor`, which is closed where they are all, or where it failed. */
export async function readDocuments(cursor: DocumentCursor): Promise<DocumentsRead> {
  cursor.batchSize(REPLY_DOCUMENTS);
  /** The keys the documents had so far, first seen first: the place of each is its column's. */
  const keys = new Set<string>();

  /** The next documents, as many as take what may be held of a result's rows at once, and whether they are the last. */
  async function next(): Promise<{ readonly rows: DocumentRow[]; readonly done: boolean }> {
    const rows: DocumentRow[] = [];
    let bytes = 0;
    while (rows.length < ROW_QUEUE_ROWS && bytes + rows.length * keys.size * CELL_BYTES < ROW_QUEUE_BYTES) {
      // oxlint-disable-next-line no-await-in-loop -- a cursor yields its documents one after another.
      const document = await cursor.next();
      if (document === null) return { rows, done: true };
      const row = serializeMongoDocument(document);
      for (const key of Object.keys(row)) keys.add(key);
      bytes += encodedRowBytes(Object.values(row).map((cell) => cell ?? null));
      rows.push(row);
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
