/**
 * The rows of one editor statement, asked for page after page as Studio reads them.
 *
 * The native protocol answers a result in pages, and between two of them the server holds nothing for it: a page's
 * state says where the next one begins. So a result Studio does not read on costs nothing, here or on the server.
 *
 * A page is bounded by its rows, never by its bytes: 500 rows of 300 KB come as one response of 150 MB. A response says
 * its length before its content, so of one longer than `PAGE_BYTES` only the head is read (`CassandraQueryResult.unread`),
 * and the same page is asked for again with as many rows as fit. A row that is large by itself is announced to Studio
 * (`RowBatch.nextRowBytes`), which makes room for it, and is read with the pull after that.
 *
 * The server reads the table of an aggregate in pages of the size a statement asks for, so a small one takes it many
 * times longer: measured on 5.0.9, `max(b)` over 60,000 rows took 0.3 s in pages of 501 rows and 4.8 s row by row. So
 * the first page is not a small one from the start, and where a page is too long, the answer of one row, which has no
 * smaller part, is asked for again as it was, and so are groups (`StatementAsked.groups`) that fit `PAGE_MAX_BYTES`.
 *
 * Only a statement that reads is asked for twice (`onlyReads`). Any other has run by the time its answer comes, so it is
 * sent once and its answer is read whole, up to `PAGE_MAX_BYTES`.
 */
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES, type RowBatch } from "@libredb/provider-sdk/calls";
import { QueryError } from "./errors";
import type { CassandraExecuteOptions, CassandraQueryResult } from "./transport";

/** The rows a page is asked for where nothing says how large they are: the driver's own default. */
export const PAGE_ROWS = 5000;

/** The longest response of several rows that is read. */
export const PAGE_BYTES = 4 * BATCH_MAX_BYTES;

/** A length as a refusal names it, rounded up, so that one just past a bound does not read as the bound. */
const mebibytes = (bytes: number): string => `${Math.ceil(bytes / 1_048_576)} MiB`;

/** What a statement is asked for, and how its rows end. */
export interface StatementAsked {
  /** Whether it only reads (`onlyReads`), so that it may be sent more than once. */
  readonly onlyReads: boolean;
  /** Whether it may group its rows (`mayGroup`), so that it is asked for as large pages as Studio makes room for. */
  readonly groups: boolean;
  /** The rows Studio wants of it; every one where it is undefined. */
  readonly maxRows: number | undefined;
  /** Aborts when nobody waits for the rows any more: no further page is asked for then. */
  readonly signal: AbortSignal;
}

export class StatementPages {
  /** The columns as the first response declared them, once one came. */
  declared: Pick<CassandraQueryResult, "fieldNames" | "columnTypes"> | undefined;
  /** The rows answered so far. */
  count = 0;
  /** Whether the rows answered are all that were asked for. */
  ended = false;
  /** Where the next page begins; undefined for the first. */
  private pageState: string | undefined;
  /** The rows the next page is asked for. */
  private pageRows = PAGE_ROWS;
  /** Whether Studio was told that the next page is a large one, and made room for it. */
  private announced = false;
  private stopped = false;
  private failure: { readonly error: unknown } | undefined;

  constructor(
    private readonly send: (options: CassandraExecuteOptions) => Promise<CassandraQueryResult>,
    private readonly asked: StatementAsked,
  ) {}

  /**
   * The rows after the ones answered before, at least one unless none is left or the size of the next is said. It is
   * called by one reader at a time. A failure is the answer to every later call too, so none reads past it.
   */
  async read(): Promise<RowBatch> {
    if (this.failure !== undefined) throw this.failure.error;
    try {
      return this.asked.onlyReads ? await this.readOn() : await this.readWhole();
    } catch (error) {
      this.failure = { error };
      throw error;
    }
  }

  /** Has no further page asked for. The one on its way is not stopped: the protocol has no cancellation. */
  stop(): void {
    this.stopped = true;
  }

  /** The answer of a statement that is sent once, whatever it answers. */
  private async readWhole(): Promise<RowBatch> {
    const { maxRows } = this.asked;
    const page = await this.send({
      ...(maxRows === undefined ? {} : { fetchSize: maxRows }),
      maxRowsLength: PAGE_MAX_BYTES,
    });
    if (page.unread !== null) {
      throw new QueryError(
        `The statement ran, but its answer takes ${mebibytes(page.bytes)}, and one of more than 32 MiB cannot be read here. Read what it changed with a SELECT of fewer rows or columns.`,
      );
    }
    const batch = this.taken(page);
    if (page.pageState !== null && !this.ended) {
      throw new QueryError(
        `The statement ran, but its answer goes on after the first ${this.count} rows, and asking for the next ones would run it again. Read what it changed with a SELECT.`,
      );
    }
    this.ended = true;
    return { ...batch, done: true };
  }

  /** The next page that has rows, or the size of a row that is large by itself. */
  private async readOn(): Promise<RowBatch> {
    const { maxRows, signal, groups } = this.asked;
    for (;;) {
      signal.throwIfAborted();
      if (this.stopped) throw new Error("The result was closed while its rows were being read.");
      const fetchSize = Math.min(this.pageRows, (maxRows ?? Infinity) - this.count);
      // oxlint-disable-next-line no-await-in-loop -- one page after the other.
      const page = await this.send({
        fetchSize,
        ...(this.pageState === undefined ? {} : { pageState: this.pageState }),
        maxRowsLength: this.announced ? PAGE_MAX_BYTES : PAGE_BYTES,
      });
      if (page.unread !== null) {
        this.declare(page);
        // One row has no smaller part, nor has an answer of more rows than the server was asked for.
        const whole = page.unread === 1 || page.unread > fetchSize;
        if (whole && page.bytes > PAGE_MAX_BYTES) throw new QueryError(tooLarge(page.bytes, page.unread));
        const rowBytes = page.bytes / page.unread;
        const asItWas = whole || (groups && page.bytes <= PAGE_MAX_BYTES);
        // Fewer than half the rows of the page that was too long, so asking again comes to an end.
        if (!asItWas) this.pageRows = this.rowsOf(rowBytes);
        if (this.announced || !(asItWas || this.isLarge(rowBytes))) continue;
        this.announced = true;
        return { rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES };
      }
      const { rows } = this.taken(page);
      this.pageState = page.pageState ?? undefined;
      this.ended ||= page.pageState === null;
      if (rows.length === 0 && !this.ended) continue;
      const rowBytes = page.bytes / rows.length;
      // At most twice as many as the last time: the rows after these may be larger, and a page too long is sent for nothing.
      this.pageRows = Math.min(2 * fetchSize, this.rowsOf(rowBytes));
      this.announced = !this.ended && this.isLarge(rowBytes);
      return { rows, done: this.ended, ...(this.announced ? { nextRowBytes: PAGE_MAX_BYTES } : {}) };
    }
  }

  /** The rows of about `rowBytes` each that a page is asked for: as many as take half of the longest one it may be. */
  private rowsOf(rowBytes: number): number {
    const wanted = (this.asked.groups ? PAGE_MAX_BYTES : PAGE_BYTES) / 2;
    return Math.max(1, Math.min(PAGE_ROWS, Math.floor(wanted / rowBytes)));
  }

  /** Whether Studio makes room for the next page first, whose rows take about `rowBytes` each. */
  private isLarge(rowBytes: number): boolean {
    return rowBytes >= BATCH_MAX_BYTES || this.pageRows * rowBytes > PAGE_BYTES;
  }

  /** The rows of `page`, positional under the columns, counted, and whether they are all Studio wants. */
  private taken(page: CassandraQueryResult): RowBatch {
    this.declare(page);
    const names = page.fieldNames ?? [];
    const rows = page.rows.map((row) => names.map((name) => row[name]));
    this.count += rows.length;
    this.ended = this.count >= (this.asked.maxRows ?? Infinity);
    return { rows, done: this.ended };
  }

  /**
   * Keeps the columns the first response declared, and holds every later one to them: the server reads the statement
   * anew for each page, so a table altered in between answers the rest under other columns.
   */
  private declare({ fieldNames, columnTypes }: CassandraQueryResult): void {
    this.declared ??= { fieldNames, columnTypes };
    if (JSON.stringify(this.declared) !== JSON.stringify({ fieldNames, columnTypes })) {
      throw new QueryError(
        "The columns of the result changed while its rows were read, so the rest cannot be shown under the first ones. Run the statement again.",
      );
    }
  }
}

/** The refusal of a response past `PAGE_MAX_BYTES` that has no smaller part: one row, or the rows of a listing. */
function tooLarge(bytes: number, rows: number): string {
  return rows === 1
    ? `One row of the result takes ${mebibytes(bytes)}, and one of more than 32 MiB cannot be read here. Select fewer columns, or leave out the largest one.`
    : `The server answers this statement only whole, with ${rows} rows of ${mebibytes(bytes)}, and more than 32 MiB cannot be read here. Ask for a part of it, such as the permissions of one role.`;
}
