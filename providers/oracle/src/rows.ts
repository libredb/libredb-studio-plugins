/**
 * The rows of one result set, part after part as they are asked for. Between two parts nothing of the result is on its
 * way, since the driver fetches only what it is asked for.
 *
 * A fetch is bounded by its rows, never by its bytes, so how many a part asks for goes by how large a row can be
 * (`mostRowBytes`), and where a column does not say that, by the rows read so far (`nextPartRows`). A row that follows a
 * large one is announced to Studio (`RowBatch.nextRowBytes`), which makes room for it, and is read alone.
 */
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES, type RowBatch } from "@libredb/provider-sdk/calls";
import { compactRecord } from "@libredb/provider-sdk/values";
import oracledb from "oracledb";
import { QueryError } from "./errors";

/**
 * The bytes one value may be sent with (`ExecuteOptions.maxLongSize`). A value that reaches it was cut, so it is past
 * what a row may take, and one of exactly `PAGE_MAX_BYTES` is whole. Even, since a national text has two bytes a letter.
 */
export const VALUE_MAX_BYTES = PAGE_MAX_BYTES + 2;

/** The rows of the first part where the columns say how large a row can be, and the most of any later one. */
const FIRST_PART_ROWS = 100;
const PART_MAX_ROWS = 1000;
/** What such a part may take where each of its rows is as large as it can be. */
const PART_MAX_BYTES = 8 * BATCH_MAX_BYTES;

/** The rows of the first part, and the most of any later one, where a column does not say how large its values can be. */
const FIRST_OPEN_PART_ROWS = 2;
const OPEN_PART_MAX_ROWS = 16;

/** What a number, a date, an interval, a row id or a boolean is counted as. */
const SCALAR_BYTES = 64;
/** The most the text of a `UROWID` takes. */
const UROWID_MAX_BYTES = 5267;
/** What one place of a vector takes, as a number and, in a sparse one, its position. */
const VECTOR_PLACE_BYTES = 16;

const SCALARS: ReadonlySet<unknown> = new Set([
  oracledb.DB_TYPE_NUMBER,
  oracledb.DB_TYPE_BINARY_FLOAT,
  oracledb.DB_TYPE_BINARY_DOUBLE,
  oracledb.DB_TYPE_BOOLEAN,
  oracledb.DB_TYPE_DATE,
  oracledb.DB_TYPE_TIMESTAMP,
  oracledb.DB_TYPE_TIMESTAMP_TZ,
  oracledb.DB_TYPE_TIMESTAMP_LTZ,
  oracledb.DB_TYPE_INTERVAL_YM,
  oracledb.DB_TYPE_INTERVAL_DS,
  oracledb.DB_TYPE_ROWID,
]);

/** The most a value of `column` takes, or undefined where its type does not say. */
function mostValueBytes({ dbType, byteSize, vectorDimensions }: oracledb.Metadata): number | undefined {
  if (byteSize !== undefined) return byteSize;
  if (SCALARS.has(dbType)) return SCALAR_BYTES;
  if (dbType === oracledb.DB_TYPE_UROWID) return UROWID_MAX_BYTES;
  if (dbType === oracledb.DB_TYPE_VECTOR && vectorDimensions !== undefined) {
    return vectorDimensions * VECTOR_PLACE_BYTES;
  }
  return undefined;
}

/** The most a row of `columns` takes, or undefined where one of them does not say how large its values can be. */
export function mostRowBytes(columns: readonly oracledb.Metadata[]): number | undefined {
  let bytes = 0;
  for (const column of columns) {
    const most = mostValueBytes(column);
    if (most === undefined) return undefined;
    bytes += most;
  }
  return bytes;
}

/**
 * How many rows the next part asks for: `most` is what a row can take, where the columns say it, `last` the rows of the
 * part before, 0 for the first, and `largest` the bytes of the largest row read so far.
 */
export function nextPartRows(most: number | undefined, last: number, largest: number): number {
  if (most !== undefined) {
    const fitting = Math.floor(PART_MAX_BYTES / Math.max(1, most));
    return Math.max(1, Math.min(fitting, last === 0 ? FIRST_PART_ROWS : PART_MAX_ROWS));
  }
  if (last === 0) return FIRST_OPEN_PART_ROWS;
  return Math.max(1, Math.min(2 * last, OPEN_PART_MAX_ROWS, Math.floor(BATCH_MAX_BYTES / Math.max(1, largest))));
}

/** About what `value` takes: a text and bytes by their length, a document by the values in it. */
function valueBytes(value: unknown): number {
  if (typeof value === "string") return Buffer.byteLength(value);
  if (typeof value !== "object" || value === null) return 8;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  let bytes = 8;
  if (Array.isArray(value)) {
    for (const item of value) bytes += valueBytes(item);
  } else if (Object.getPrototypeOf(value) === Object.prototype) {
    for (const [key, item] of Object.entries(value)) bytes += key.length + valueBytes(item);
  }
  return bytes;
}

const rowBytes = (row: readonly unknown[]): number =>
  row.reduce<number>((bytes, value) => bytes + valueBytes(value), 0);

/** A row past `PAGE_MAX_BYTES`, which is not answered. */
export class RowTooLargeError extends QueryError {
  constructor() {
    super(
      "One row of the result takes more than 32 MiB and cannot be read here. Select fewer or smaller columns, for example a part of the largest value with DBMS_LOB.SUBSTR(), or its size with DBMS_LOB.GETLENGTH().",
    );
  }
}

/** A value as the result answers it, in place of the one the driver made. */
export type ValueForm = (value: unknown) => unknown;

/** How a call of the driver is sent, in turn with the others on its connection. */
export type Send = <Answer>(call: () => Promise<Answer>) => Promise<Answer>;

export class ResultRows {
  /** The rows read so far. */
  count = 0;
  private last = 0;
  private largest = 0;
  private readonly most: number | undefined;
  private readonly cursorPlaces: readonly number[];
  private readonly forms: readonly (readonly [place: number, form: ValueForm])[];

  /** `forms` has the form of a column's values at its place, where they have one of their own. */
  constructor(
    private readonly resultSet: oracledb.ResultSet,
    columns: readonly oracledb.Metadata[],
    forms: readonly (ValueForm | undefined)[],
    private readonly send: Send,
  ) {
    this.most = mostRowBytes(columns);
    this.forms = forms.flatMap((form, place) => (form === undefined ? [] : [[place, form]]));
    this.cursorPlaces = columns.flatMap(({ dbType }, place) => (dbType === oracledb.DB_TYPE_CURSOR ? [place] : []));
  }

  /**
   * The rows after the ones read before, at most `atMost` of them, and the bytes they take.
   *
   * @throws {RowTooLargeError} For a row past `PAGE_MAX_BYTES`.
   */
  // Not an async function: Node keeps the last part of one that waits for the next.
  read(atMost = Number.POSITIVE_INFINITY): Promise<RowBatch & { readonly bytes: number }> {
    const asked = Math.min(nextPartRows(this.most, this.last, this.largest), atMost);
    return this.send(() => this.resultSet.getRows(asked)).then((rows) => {
      if (this.cursorPlaces.length === 0) return this.take(rows, asked);
      return this.readCursors(rows).then(() => this.take(rows, asked));
    });
  }

  /** Ends it, which the driver refuses while one of its parts is on its way. No round trip goes with it. */
  close(): Promise<void> {
    return this.resultSet.close();
  }

  /** `rows`, which the driver made for this call, with each value in its form. */
  private take(rows: unknown[][], asked: number): RowBatch & { readonly bytes: number } {
    let bytes = 0;
    for (const row of rows) {
      // The driver answers a value it had cut as undefined, and none else.
      if (row.includes(undefined)) throw new RowTooLargeError();
      for (const [place, form] of this.forms) row[place] = form(row[place]);
      const size = rowBytes(row);
      if (size > PAGE_MAX_BYTES) throw new RowTooLargeError();
      this.largest = Math.max(this.largest, size);
      bytes += size;
    }
    this.count += rows.length;
    this.last = asked;
    const done = rows.length < asked;
    const isLarge = !done && this.largest >= BATCH_MAX_BYTES;
    return { rows, done, bytes, ...(isLarge ? { nextRowBytes: PAGE_MAX_BYTES } : {}) };
  }

  /** Puts the rows of each cursor in `rows` in its place. Every cursor is closed, also after one that failed. */
  private async readCursors(rows: unknown[][]): Promise<void> {
    let failure: { readonly error: unknown } | undefined;
    for (const row of rows) {
      let bytes = 0;
      for (const place of this.cursorPlaces) {
        const cursor = row[place] as oracledb.ResultSet | null;
        if (cursor === null) continue;
        try {
          // oxlint-disable-next-line no-await-in-loop -- one after the other on the one connection.
          if (failure === undefined) bytes += await this.readCursor(cursor, row, place, PAGE_MAX_BYTES - bytes);
        } catch (error) {
          failure = { error };
        }
        try {
          // oxlint-disable-next-line no-await-in-loop -- as above.
          await cursor.close();
        } catch (error) {
          failure ??= { error };
        }
      }
    }
    if (failure !== undefined) throw failure.error;
  }

  /** Reads `cursor` to its end into `row`, as records under its columns' names, and answers the bytes they take. */
  private async readCursor(cursor: oracledb.ResultSet, row: unknown[], place: number, left: number): Promise<number> {
    const names = cursor.metaData.map(({ name }) => name);
    const nested = new ResultRows(cursor, cursor.metaData, [], this.send);
    const records: Record<string, unknown>[] = [];
    let bytes = 0;
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      const part = await nested.read();
      bytes += part.bytes;
      if (bytes > left) throw new RowTooLargeError();
      for (const values of part.rows) records.push(compactRecord(names.map((name, at) => [name, values[at]])));
      done = part.done;
    }
    row[place] = records;
    return bytes;
  }
}
