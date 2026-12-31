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
 * A page waits as the bytes the server sent, and the values of its rows are made as they are read, `ROW_QUEUE_BYTES` of
 * them at a time or one larger row (`CassandraSentRows`): so what a result takes here goes by its bytes, whatever its
 * rows hold. None of the rows answered is held.
 *
 * Only a statement that reads is asked for twice (`onlyReads`). Any other has run by the time its answer comes, so it is
 * sent once and its answer is read whole, up to `PAGE_MAX_BYTES`.
 */
import {
  BATCH_MAX_BYTES,
  PAGE_MAX_BYTES,
  ROW_QUEUE_BYTES,
  type RowBatch,
  type Warning,
} from "@libredb/provider-sdk/calls";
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
  /** What a failure to send the statement or to read its rows is thrown as. */
  readonly failure: (error: unknown) => Error;
}

export class StatementPages {
  /** The columns as the first response declared them, once one came. */
  declared: Pick<CassandraQueryResult, "fieldNames" | "columnTypes"> | undefined;
  /** The rows of the pages that came. */
  count = 0;
  /** Whether the page that waits, or the one read last, is the last there is or that was asked for. */
  isLast = false;
  /** The places of the columns in which a row read so far shows its collections as text. */
  readonly textPlaces = new Set<number>();
  /** The page that waits, until its rows are read. */
  private page: CassandraQueryResult | undefined;
  /** Where the next page begins; undefined for the first. */
  private pageState: string | undefined;
  /** The rows the next page is asked for. */
  private pageRows = PAGE_ROWS;
  /** Whether the next page is a large one, which Studio makes room for before it is read, and whether it was told. */
  private announced: "no" | "to tell" | "told" = "no";
  private stopped = false;
  private failure: { readonly error: unknown } | undefined;

  constructor(
    private readonly send: (options: CassandraExecuteOptions) => Promise<CassandraQueryResult>,
    private readonly asked: StatementAsked,
  ) {}

  /** Whether every row that was asked for has been read. */
  get ended(): boolean {
    return this.isLast && this.page === undefined;
  }

  /** Whether the page that waits is the whole answer, and as small as one part of a larger one. */
  get isSmall(): boolean {
    return this.isLast && this.page !== undefined && this.page.bytes < ROW_QUEUE_BYTES;
  }

  /**
   * Has the next page wait here, unless one does, or finds that it is a large one. No value of its rows is made. It and
   * `read` are called by one reader at a time. A failure is the answer to every later call too, so none reads past it.
   */
  load(): Promise<void> {
    return this.telling(() => this.next());
  }

  /** The rows after the ones answered before, at least one unless none is left or the size of the next is said. */
  read(): Promise<RowBatch> {
    return this.telling(async () => {
      await this.next();
      if (this.page === undefined) {
        this.announced = "told";
        return { rows: [], done: false, nextRowBytes: PAGE_MAX_BYTES };
      }
      const rows = this.rowsOfPage(this.page);
      if (this.page !== undefined || this.announced === "no") return { rows, done: this.ended };
      this.announced = "told";
      return { rows, done: false, nextRowBytes: PAGE_MAX_BYTES };
    });
  }

  /**
   * Has no further page asked for, and lets go of the one that waits. One on its way is not stopped: the protocol has
   * no cancellation.
   */
  stop(): void {
    this.stopped = true;
    this.page = undefined;
  }

  private async telling<Answer>(run: () => Promise<Answer>): Promise<Answer> {
    if (this.failure !== undefined) throw this.failure.error;
    try {
      return await run();
    } catch (error) {
      this.page = undefined;
      this.failure = { error: this.asked.failure(error) };
      throw this.failure.error;
    }
  }

  private async next(): Promise<void> {
    if (this.page !== undefined || this.announced === "to tell") return;
    await (this.asked.onlyReads ? this.askOn() : this.askOnce());
  }

  private goOn(): void {
    if (this.stopped) throw new Error("The result was closed while its rows were being read.");
  }

  /** The answer of a statement that is sent once, whatever it answers. */
  private async askOnce(): Promise<void> {
    const { maxRows } = this.asked;
    this.goOn();
    const page = await this.send({
      ...(maxRows === undefined ? {} : { fetchSize: maxRows }),
      maxRowsLength: PAGE_MAX_BYTES,
      asSent: true,
    });
    if (page.unread !== null) {
      throw new QueryError(
        `The statement ran, but its answer takes ${mebibytes(page.bytes)}, and one of more than 32 MiB cannot be read here. Read what it changed with a SELECT of fewer rows or columns.`,
      );
    }
    this.take(page);
    if (!this.isLast) {
      throw new QueryError(
        `The statement ran, but its answer goes on after the first ${this.count} rows, and asking for the next ones would run it again. Read what it changed with a SELECT.`,
      );
    }
  }

  /** The next page that has rows, or the size of a row that is large by itself. */
  private async askOn(): Promise<void> {
    const { maxRows, signal, groups } = this.asked;
    for (;;) {
      signal.throwIfAborted();
      this.goOn();
      const fetchSize = Math.min(this.pageRows, (maxRows ?? Infinity) - this.count);
      // oxlint-disable-next-line no-await-in-loop -- one page after the other.
      const page = await this.send({
        fetchSize,
        ...(this.pageState === undefined ? {} : { pageState: this.pageState }),
        maxRowsLength: this.announced === "told" ? PAGE_MAX_BYTES : PAGE_BYTES,
        asSent: true,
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
        if (this.announced === "told" || !(asItWas || this.isLarge(rowBytes))) continue;
        this.announced = "to tell";
        return;
      }
      const rows = this.take(page);
      if (rows === 0 && !this.isLast) continue;
      const rowBytes = page.bytes / rows;
      // At most twice as many as the last time: the rows after these may be larger, and a page too long is sent for nothing.
      this.pageRows = Math.min(2 * fetchSize, this.rowsOf(rowBytes));
      this.announced = !this.isLast && this.isLarge(rowBytes) ? "to tell" : "no";
      return;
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

  /** Has `page` wait, its rows counted, and answers how many they are. */
  private take(page: CassandraQueryResult): number {
    this.declare(page);
    const rows = page.sent?.left ?? page.rows.length;
    this.count += rows;
    this.isLast = page.pageState === null || this.count >= (this.asked.maxRows ?? Infinity);
    this.pageState = page.pageState ?? undefined;
    this.page = rows === 0 && !this.isLast ? undefined : page;
    return rows;
  }

  /** The next rows of `page`, positional under the columns. After its last ones it waits no more. */
  private rowsOfPage({ sent, rows, fieldNames }: CassandraQueryResult): readonly (readonly unknown[])[] {
    const read = sent?.read(ROW_QUEUE_BYTES) ?? rows.map((row) => (fieldNames ?? []).map((name) => row[name]));
    for (const place of sent?.textPlaces ?? []) this.textPlaces.add(place);
    if ((sent?.left ?? 0) === 0) this.page = undefined;
    return read;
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
