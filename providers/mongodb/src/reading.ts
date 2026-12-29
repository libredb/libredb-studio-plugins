/**
 * The documents a command's cursor answers, read from the server as they are asked for.
 *
 * Two documents of one collection need not share keys, and a result states its columns before its first row. So the
 * first documents are read before the command is answered, about as many as a result holds of its rows at once, and
 * their keys are its columns. Where they are all there are, the answer is whole. Otherwise the cursor stays open, each
 * further read goes on where the one before stopped, and a document adds the keys that none before it had
 * (`RowBatch.newColumns`).
 *
 * As values a document can take 30 times its bytes, so of a result still being read the documents wait as those bytes:
 * the first ones are read for their keys alone, and a read makes the values of the rows it answers, about 256 KiB of
 * documents or one that is larger, once it has them all. So no value stands while the server is waited for. A document
 * of too many items to be made values of is a row of texts (`document-text.ts`).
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
  ROW_MAX_PARTS,
  ROW_QUEUE_BYTES,
  ROW_QUEUE_ROWS,
  type RowReader,
} from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import type { BSONSerializeOptions } from "mongodb";
import * as mongodbDriver from "mongodb";
import { documentOf, type DocumentSize, elementAt, sizeOf } from "./bson-elements";
import { keysOf, textRowOf } from "./document-text";
import { QueryError } from "./kinds";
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

/**
 * The most items a result that is answered whole may have, since its values wait for the host. Only keys that are numbers
 * (`DocumentSize`) make so many of the bytes such a result has.
 */
const WHOLE_MAX_ITEMS = 65_536;

/** What a cell takes in its row whatever it holds, one that its document lacks too. */
const CELL_BYTES = 8;

/** The option a cursor is opened with that `readDocuments` reads: it answers each document as its own BSON bytes. */
export const RAW_DOCUMENTS = Object.freeze({ raw: true });

/**
 * The option a `distinct` is sent with. The server answers all of its values in one reply, up to 16 MiB of them, and the
 * package's patch of bson hands their list over as the bytes it came as.
 */
export const RAW_VALUES = Object.freeze({ fieldsAsRaw: Object.freeze({ values: "bytes" }) });

/** The part of a cursor its documents are read through, one opened with `RAW_DOCUMENTS`. */
export interface DocumentCursor {
  batchSize(size: number): unknown;
  /** How many documents of the last reply were not taken yet. */
  bufferedCount(): number;
  next(): Promise<unknown>;
  close(): Promise<void>;
}

/** A cursor over documents that are here already, which `next` answers one after the other while `isLeft`. */
function cursorOver(isLeft: () => boolean, next: () => unknown): DocumentCursor {
  const cursor: DocumentCursor & { readonly cursorOptions: object } = {
    cursorOptions: {},
    batchSize: () => undefined,
    bufferedCount: () => (isLeft() ? 1 : 0),
    next: async () => (isLeft() ? next() : null),
    async close() {},
  };
  return cursor;
}

/** A cursor over what a `findOne` opened with `RAW_DOCUMENTS` answered: its document, or none. */
export function oneDocument(document: unknown): DocumentCursor {
  let left = document;
  return cursorOver(
    () => left !== null,
    () => {
      const next = left;
      left = null;
      return next;
    },
  );
}

/** A cursor over what a `distinct` of `field` sent with `RAW_VALUES` answered: each value is a document of that field. */
export function valuesOf(list: unknown, field: string): DocumentCursor {
  if (!(list instanceof Uint8Array)) throw new QueryError("The server answered the distinct with no list of values");
  const name = Buffer.from(`${field}\0`);
  const end = list.byteLength - 1;
  let at = 4;
  return cursorOver(
    () => at < end,
    () => {
      const { value, next } = elementAt(list, at);
      const document = documentOf(list.subarray(at, at + 1), name, list.subarray(value, next));
      // One whose value does not end where it should ends the read as it is decoded, in the driver's words.
      at = next;
      return document;
    },
  );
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

/** A document as it waits: its bytes, as the server sent them, and what they tell of its size. */
interface TakenDocument extends DocumentSize {
  readonly bytes: Uint8Array;
}

/** Whether so many items are more than are made values of, so that they are shown as text. */
const areTooMany = (items: number): boolean => items > ROW_MAX_PARTS;

/** What a cursor's first documents tell: every document, or the columns of the first ones and what reads them all. */
export type DocumentsRead =
  { readonly rows: DocumentRow[] } | { readonly fields: string[]; readonly reader: RowReader };

/**
 * Reads the first documents of `cursor`, which is closed where they are all, or where it failed. Each is decoded with
 * `options`, those of its collection, as the driver decodes one it does not hand over as bytes.
 */
export async function readDocuments(cursor: DocumentCursor, options: BSONSerializeOptions): Promise<DocumentsRead> {
  // Without `fieldsAsRaw`, which the collection sets to an empty object: the driver looks a field's name up in it, and
  // finds what every object inherits where the name is `constructor`.
  const decoding = {
    ...options,
    raw: false,
    fieldsAsRaw: undefined,
    validation: { utf8: options.enableUtf8Validation !== false },
  };
  cursor.batchSize(FIRST_REPLY_DOCUMENTS);
  /** The keys the documents had so far, first seen first, each with its column's place. */
  const keys = new Map<string, number>();
  /** The places of the columns in which a row read so far has its documents and lists as text. */
  const textPlaces = new Set<number>();
  /** The documents taken from the cursor and not answered yet. */
  let waiting: TakenDocument[] = [];
  /** Whether none is left in the cursor. Of a result still being read that is met only once none waits either. */
  let ended = false;
  /** The documents taken of the reply the driver holds, and what they take in it. */
  let taken = { documents: 0, bytes: 0 };
  /** The bytes of every document so far. */
  let readBytes = 0;

  const decode = (bytes: Uint8Array) => mongodbDriver.BSON.deserialize(bytes, decoding);
  const addKeys = (added: readonly string[]) => {
    for (const key of added) if (!keys.has(key)) keys.set(key, keys.size);
  };

  /** The next document, or null after the last one. */
  async function nextDocument(): Promise<TakenDocument | null> {
    if (taken.documents > 0 && cursor.bufferedCount() === 0) {
      const mayTake = Math.min(Math.max(readBytes, REPLY_BYTES), REPLY_MAX_BYTES);
      askLaterRepliesFor(cursor, Math.max(Math.floor((mayTake * taken.documents) / taken.bytes), 1));
      taken = { documents: 0, bytes: 0 };
    }
    const bytes = (await cursor.next()) as Uint8Array | null;
    if (bytes === null) return null;
    let { members, items } = sizeOf(bytes);
    // The driver says what is wrong with a document whose bytes do not hold together.
    if (Number.isNaN(members)) [members, items] = [Object.keys(decode(bytes)).length, 0];
    taken.documents += 1;
    taken.bytes += bytes.byteLength + INDEX_BYTES + members * INDEX_MEMBER_BYTES;
    readBytes += bytes.byteLength;
    return { bytes, members, items };
  }

  /** Whether so many documents of so many bytes are as many as may be held of a result's rows at once. */
  const areEnough = (documents: number, bytes: number): boolean =>
    documents >= ROW_QUEUE_ROWS || bytes + documents * keys.size * CELL_BYTES >= ROW_QUEUE_BYTES;

  /** Takes the documents the result begins with, for their keys. */
  async function takeFirst(): Promise<void> {
    let bytes = 0;
    let items = 0;
    while (!areEnough(waiting.length, bytes) && items <= WHOLE_MAX_ITEMS) {
      // oxlint-disable-next-line no-await-in-loop -- a cursor yields its documents one after another.
      const document = await nextDocument();
      if (document === null) {
        ended = true;
        return;
      }
      addKeys(keysOf(document.bytes, decode, areTooMany(document.items)));
      bytes += document.bytes.byteLength;
      items += document.items;
      waiting.push(document);
    }
  }

  /**
   * Takes the documents that follow, no further than the driver holds them: the server is asked for its next reply by
   * the read that has nothing else to answer.
   */
  async function takeNext(): Promise<void> {
    let bytes = 0;
    do {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const document = await nextDocument();
      if (document === null) {
        ended = true;
        return;
      }
      bytes += document.bytes.byteLength;
      waiting.push(document);
    } while (!areEnough(waiting.length, bytes) && cursor.bufferedCount() > 0);
  }

  /** The row `document` is, whose keys have their places then. */
  function rowOf({ bytes, items }: TakenDocument): DocumentRow {
    const { row, textKeys } = areTooMany(items)
      ? textRowOf(bytes, decode)
      : { row: serializeMongoDocument(decode(bytes)), textKeys: [] };
    addKeys(Object.keys(row));
    for (const key of textKeys) textPlaces.add(keys.get(key)!);
    return row;
  }

  /**
   * The rows of the documents that wait, from the first on as many as are enough and have no more items together than one
   * may have, one that is large by itself.
   */
  function rowsAnswered(): DocumentRow[] {
    const rows: DocumentRow[] = [];
    let bytes = 0;
    let items = 0;
    for (const document of waiting) {
      items += document.items;
      const isLarge = document.bytes.byteLength > ROW_QUEUE_BYTES || areTooMany(items);
      if (rows.length > 0 && (isLarge || areEnough(rows.length, bytes))) break;
      bytes += document.bytes.byteLength;
      rows.push(rowOf(document));
    }
    waiting = waiting.slice(rows.length);
    return rows;
  }

  let whole: DocumentRow[] | undefined;
  let isOpen = false;
  try {
    await takeFirst();
    if (ended) whole = waiting.map(rowOf);
    else isOpen = true;
  } finally {
    if (!isOpen) await cursor.close();
  }
  if (whole !== undefined) return { rows: whole };

  const fields = uniqueFieldNames([...keys.keys()]);
  let names = fields;
  let count = 0;
  /** The columns of the keys that came since `names`, an empty key named and none like an earlier column. */
  const broughtColumns = (): Column[] => {
    const known = names.length;
    if (known === keys.size) return [];
    names = uniqueFieldNames([...names, ...[...keys.keys()].slice(known)]);
    return names.slice(known).map((name) => ({ name }));
  };
  return {
    fields,
    reader: {
      textPlaces,
      async read() {
        try {
          if (waiting.length === 0 && !ended) await takeNext();
          const rows = rowsAnswered();
          count += rows.length;
          const newColumns = broughtColumns();
          const all = [...keys.keys()];
          return {
            rows: rows.map((row) => documentCells(row, all)),
            done: ended,
            ...(newColumns.length > 0 && { newColumns }),
          };
        } catch (error) {
          throw mapMongoError(error);
        }
      },
      async close() {
        waiting = [];
        await cursor.close();
        return ended ? { rowCount: count } : {};
      },
    },
  };
}
