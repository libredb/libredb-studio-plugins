/**
 * A caller's batch, its rows read from the server as they are asked for.
 *
 * `mssql` hands an answer over at its end, every row of it parsed by then, so a result of a million rows stood in memory
 * before anyone saw its first. `CallerRun` has the driver's request emit its rows instead (`stream`): the rows of the
 * first result go into a row queue, which stops reading the connection while it is full, so the server waits with the
 * rest. An answer that ends before the queue is full is put together as the driver gives it.
 *
 * A BATCH IS READ TO ITS END, whatever is read of its rows. The server runs it as its rows are taken, and a statement
 * after the ones already answered may write, so one is never stopped for having answered enough.
 *
 * A BATCH THAT FAILS does so at its end, with its last error: SQL Server goes on after an error that does not end the
 * batch, and the driver, asked for the whole answer, throws the last one. Asked for rows it throws none and emits each,
 * so the last one emitted is the failure. The rows that come after an error are read to nobody.
 */
import { ROW_QUEUE_BYTES, ROW_QUEUE_ROWS, type RowBatch, type RowQueue, rowQueue } from "@libredb/provider-sdk/calls";
import { mapDriverError } from "./errors";

/** A recordset as `mssql` answers it in array row mode: rows of values, and the list of its columns hung off it. */
export type ArrayModeRecordset = unknown[] & { columns?: unknown };

/** What a batch answered, held whole. */
export interface WholeAnswer {
  readonly recordset: ArrayModeRecordset | undefined;
  readonly recordsets: readonly ArrayModeRecordset[];
  readonly rowsAffected: readonly number[] | undefined;
}

type DriverCallback = (error: unknown, result?: { readonly rowsAffected?: readonly number[] }) => void;

/** The part of `mssql`'s request a run drives. The driver ships no types. */
export interface DriverRequest {
  stream: boolean | null;
  arrayRowMode: boolean | null;
  on(event: "recordset", listener: (columns: unknown) => void): unknown;
  on(event: "row", listener: (row: readonly unknown[]) => void): unknown;
  on(event: "error", listener: (error: unknown) => void): unknown;
  query(sql: string, callback: DriverCallback): unknown;
  batch(sql: string, callback: DriverCallback): unknown;
  pause(): unknown;
  resume(): unknown;
  cancel(): unknown;
}

/** The results held beside the first one. */
interface ResultsAside {
  readonly sets: ArrayModeRecordset[];
  /** The rows of these results, and one for each result itself. */
  rows: number;
  bytes: number;
}

/** What the place of a value in its row takes, whatever the value holds. */
const CELL_BYTES = 8;

/**
 * About what `value` takes: its place in the row, and beside it a text at two bytes a character, a binary value at its
 * own bytes, and any other object as its JSON.
 */
function valueBytes(value: unknown): number {
  if (typeof value === "string") return CELL_BYTES + 2 * value.length;
  if (ArrayBuffer.isView(value)) return CELL_BYTES + value.byteLength;
  if (typeof value !== "object" || value === null || value instanceof Date) return CELL_BYTES;
  // A spatial value, which the driver answers as its shapes and points.
  return CELL_BYTES + JSON.stringify(value).length;
}

/** About what `row` takes. A joined FOR JSON or FOR XML text comes as an object that holds it, not as an array. */
function rowBytes(row: object): number {
  let bytes = 0;
  for (const value of Array.isArray(row) ? row : Object.values(row)) bytes += valueBytes(value);
  return bytes;
}

/** About what the description of `columns` takes. */
function columnsBytes(columns: unknown): number {
  if (!Array.isArray(columns)) return 0;
  return (columns as { readonly name: string }[]).reduce((bytes, { name }) => bytes + valueBytes(name), 0);
}

/** One batch of a caller's on its way. */
export class CallerRun {
  /** The driver's description of the first result's columns, once the server sent it. */
  columns: unknown;
  /** Settles once the batch ended or failed and the driver has given its connection back. It never rejects. */
  readonly over: Promise<void>;

  private readonly queue: RowQueue;
  private hasFirst = false;
  /** Whether the rows that come now are the first result's. */
  private inFirst = false;
  /** Whether anyone will still read the first result's rows. */
  private wanted = true;
  /** How many rows of the first result came, read or not. */
  private sent = 0;
  /** How many results came after it. */
  private later = 0;
  /** The results held beside it; undefined once they were let go, and none is held from then on. */
  private aside: ResultsAside | undefined = { sets: [], rows: 0, bytes: 0 };
  private failure: { readonly error: unknown } | undefined;
  /** Whether the driver is done with the request, so there is nothing left to let go on. */
  private isOver = false;
  private rowsAffected: readonly number[] | undefined;

  /**
   * Sends `sql` on `request`, whose parameters are bound, through its `query` or its `batch`. `onEnd` is called once,
   * when the batch ended or failed and the driver has given its connection back.
   */
  constructor(
    private readonly request: DriverRequest,
    via: "query" | "batch",
    sql: string,
    onEnd: () => void = () => {},
  ) {
    let settle = () => {};
    this.over = new Promise((resolve) => {
      settle = resolve;
    });
    this.queue = rowQueue({
      pause: () => request.pause(),
      resume: () => {
        if (!this.isOver) request.resume();
      },
    });
    request.stream = true;
    request.arrayRowMode = true;
    request.on("recordset", (columns) => this.describe(columns));
    request.on("row", (row) => this.take(row));
    request.on("error", (error) => {
      this.failure = { error };
      this.wanted = false;
      this.aside = undefined;
    });
    // In stream mode the callback has no error: each one, a connection that could not be had too, was an `error` event.
    request[via](sql, (_error, result) => {
      this.isOver = true;
      // A request ends with its connection too, while `tedious` still parses the bytes that had come before the loss.
      // At the end of those it calls the request back again, which it no longer has, and throws where nobody can catch
      // it. A pause stops that parser, and nothing resumes it. After any other end the request has no parser left, and
      // the next statement has a request of its own.
      request.pause();
      this.rowsAffected = result?.rowsAffected;
      if (this.failure === undefined) this.queue.end();
      else this.queue.fail(mapDriverError(this.failure.error));
      onEnd();
      settle();
    });
  }

  /** Has the server stop the batch, which then fails as cancelled, and lets a request that waits go on to that end. */
  cancel(): void {
    this.request.cancel();
  }

  /** Whether the batch ended without a failure. */
  get ended(): boolean {
    return this.queue.ended;
  }

  /** Whether the batch ended and every result it has is held, so that `whole` answers them. */
  get isWhole(): boolean {
    return this.ended && this.leftOut === 0;
  }

  /** How many results are held no more: every one after the first, once they were let go. */
  get leftOut(): number {
    return this.aside === undefined ? this.later : 0;
  }

  /** The batch's count: the first the server stated, or the first result's rows where it stated none. */
  get count(): number {
    return this.rowsAffected?.[0] ?? this.sent;
  }

  /**
   * Settles once the batch ended, or once its first result has as many rows here as the queue holds.
   *
   * @throws {MssqlError} The batch's failure.
   */
  firstPart(): Promise<void> {
    return this.queue.filled();
  }

  /** The answer as the driver gives it, where it `isWhole` and no row of it was read. */
  async whole(): Promise<WholeAnswer> {
    const { rows } = await this.queue.read();
    const recordset = this.hasFirst ? Object.assign([...rows], { columns: this.columns }) : undefined;
    const recordsets = recordset === undefined ? [] : [recordset, ...(this.aside?.sets ?? [])];
    return { recordset, recordsets, rowsAffected: this.rowsAffected };
  }

  /** The next rows of the first result, the only ones held from here on, `done` once the batch ended. */
  next(): Promise<RowBatch> {
    this.aside = undefined;
    return this.queue.read();
  }

  /**
   * Reads the batch to its end and keeps none of its rows. Its failure is thrown here, unless a call threw it already.
   */
  async rest(): Promise<void> {
    this.wanted = false;
    this.aside = undefined;
    await this.queue.discard();
  }

  private describe(columns: unknown): void {
    // A statement that only sets variables describes no column, and the driver makes no result of it.
    if (Array.isArray(columns) && columns.length === 0) return;
    this.inFirst = !this.hasFirst;
    if (this.inFirst) {
      this.hasFirst = true;
      this.columns = columns;
      return;
    }
    this.later += 1;
    this.aside?.sets.push(Object.assign([], { columns }));
    this.countAside(columnsBytes(columns));
  }

  private take(row: readonly unknown[]): void {
    if (this.inFirst) {
      this.sent += 1;
      if (this.wanted) this.queue.push(row, rowBytes(row));
      return;
    }
    if (this.aside === undefined) return;
    this.aside.sets.at(-1)!.push(row);
    this.countAside(rowBytes(row));
  }

  /** Counts what was just held aside, and lets go of all of it once it is as much as the queue holds. */
  private countAside(bytes: number): void {
    if (this.aside === undefined) return;
    this.aside.rows += 1;
    this.aside.bytes += bytes;
    if (this.aside.rows >= ROW_QUEUE_ROWS || this.aside.bytes >= ROW_QUEUE_BYTES) this.aside = undefined;
  }
}
