/**
 * The byte budgets of a result, the row measure and a batch holder for rows already in memory.
 *
 * A result crosses from a provider in batches: the host asks a `ResultSource` for at most so many rows and bytes, and
 * the source answers within that, never splitting a row, so a batch of one row may be larger. A row's size is the
 * UTF-8 length of its encoded JSON text, and a batch's and a page's size is the sum of their rows'.
 *
 * A result whose rows are documents can state sparse rows (`ResultSource.sparseRows`): in such a result, and only
 * there, a row's own cell whose value is `undefined` is a member the row lacks, which the host leaves out of the row
 * it answers, where a `null` cell stays a null member. Such a cell is measured as `null`, 4 bytes, so the row's size is
 * the length of its JSON text with `null` in each absent place, and a row of W cells never measures under 5W + 1 bytes,
 * as a row of nulls. A result that does not state it refuses an `undefined` cell as the value codec refuses it.
 *
 * `rowsSource` and `sparseRowsSource` are the provider's side over rows a driver already materialised, and
 * `readerSource` (./reading.ts) over rows it reads as they are asked for. The host's side is the pump (./pump.ts).
 */
import { encodedLengthWithin } from "../values/codec";
import type { BatchLimit, Column, ResultSource, RowBatch } from "./types";

/** The most bytes of rows one batch may hold, unless it holds one row. */
export const BATCH_MAX_BYTES = 1048576;

/** The most bytes of rows one page may hold. */
export const PAGE_MAX_BYTES = 33554432;

/** The UTF-8 length of `text`, counted over its UTF-16 code units, a lone surrogate as the three bytes of U+FFFD. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * The size of `row`: the UTF-8 length of `JSON.stringify(encodeValue(row))`, counted without building either.
 *
 * @throws {ValueCodecError} For a cell outside the value codec's domain.
 */
export function encodedRowBytes(row: readonly unknown[]): number {
  return encodedRowBytesWithin(row, Number.MAX_SAFE_INTEGER);
}

/**
 * The size of `row` as `encodedRowBytes` answers it where it is at most `limit`, and one more than `limit` for a larger
 * row, of which it reads no more than that. For a value that takes more as JSON than it holds in memory, as one with the
 * same object at many places does.
 *
 * @throws {ValueCodecError} For a cell it reads that is outside the value codec's domain.
 */
export function encodedRowBytesWithin(row: readonly unknown[], limit: number): number {
  return encodedLengthWithin(row, limit);
}

/**
 * A result source over `rows`, already in memory: each `next` answers the rows that follow, at most `limit.maxRows` of
 * them and at most `limit.maxBytes` of their size, except that a row larger than `limit.maxBytes` comes alone. The
 * rows are measured with the pull's own measure, `limit.measure`, never copied. The source states that its statement
 * runs whole (`ResultSource.runsWhole`), for it has ended, and does not state sparse rows, so an `undefined` cell is
 * refused by the pump.
 */
export function rowsSource(
  columns: readonly Column[],
  rows: readonly (readonly unknown[])[],
  rowCount?: number,
): ResultSource {
  return heldRows(columns, rows, rowCount, false);
}

/**
 * `rowsSource` for a result that states sparse rows (`ResultSource.sparseRows`): a row's own cell whose value is
 * `undefined` is a member the row lacks, left out of the row the host answers, and measured as `null`; a `null` cell
 * stays a null member.
 */
export function sparseRowsSource(
  columns: readonly Column[],
  rows: readonly (readonly unknown[])[],
  rowCount?: number,
): ResultSource {
  return heldRows(columns, rows, rowCount, true);
}

/** The source `rowsSource` and `sparseRowsSource` answer, stating sparse rows when `sparse` is true. */
function heldRows(
  columns: readonly Column[],
  rows: readonly (readonly unknown[])[],
  rowCount: number | undefined,
  sparse: boolean,
): ResultSource {
  let at = 0;
  let closed = false;
  return Object.freeze({
    columns,
    ...(rowCount === undefined ? {} : { rowCount }),
    ...(sparse ? { sparseRows: true as const } : {}),
    // The rows are all here, so the statement has ended.
    runsWhole: true as const,
    async next(limit: BatchLimit): Promise<RowBatch> {
      if (closed) throw new Error("The result source was closed, so it answers no more batches.");
      const batch: (readonly unknown[])[] = [];
      let bytes = 0;
      while (at < rows.length && batch.length < limit.maxRows) {
        const size = limit.measure(rows[at]);
        if (batch.length > 0 && bytes + size > limit.maxBytes) break;
        batch.push(rows[at]);
        bytes += size;
        at += 1;
        if (bytes >= limit.maxBytes) break;
      }
      return { rows: batch, done: at >= rows.length };
    },
    async close(): Promise<void> {
      closed = true;
    },
  });
}
