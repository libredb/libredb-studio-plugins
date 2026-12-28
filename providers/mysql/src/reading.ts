/**
 * A caller's statement, its rows read from the server as they are asked for.
 *
 * mysql2 hands an answer over at its end where a command has a callback, every row of it parsed by then, so a result of
 * a million rows stood in memory before anyone saw its first. A command without one keeps no row and tells of each as it
 * comes: `CallerStatement` listens to it, and puts the rows of the first result into a row queue, which stops reading
 * the connection while it is full, so the server waits with the rest. An answer that ends before the queue is full is
 * the one mysql2 gives.
 *
 * A STATEMENT IS READ TO ITS END, whatever is read of its rows. The server runs it as its rows are taken, and nothing it
 * sends says that the rest of a statement only reads: a function called in its select list may write, and a CALL goes on
 * with the rest of its procedure. So one is never stopped for having answered enough, nor for a row too large to be
 * read: whoever reads its rows is told of that (`ROW_TOO_LARGE`) once it ended, or of its own failure where it has one.
 */
import { ROW_QUEUE_BYTES, ROW_QUEUE_ROWS, type RowBatch, type RowQueue, rowQueue } from "@libredb/provider-sdk/calls";
import type { FieldPacket, QueryOptions, ResultSetHeader } from "mysql2/promise";
import { QueryError, ROW_TOO_LARGE } from "./errors";
import { type LargeRowTaker, type PacketConnection, takesLargeRows } from "./packets";

/** One mysql2 command: what it tells of its statement's answer. */
interface CallerCommand {
  /**
   * The callback the command was handed. mysql2 reads it at each row, which it keeps for the callback's sake or, where
   * there is none, tells of with `result`.
   */
  onResult?: unknown;
  /** The columns of the result that begins, or undefined where it is an OK packet. */
  on(event: "fields", listener: (fields?: FieldPacket[]) => void): unknown;
  /** A row of that result, or its OK packet. */
  on(event: "result", listener: (result: unknown[] | ResultSetHeader) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  /** The answer ended, also after an `error`. */
  on(event: "end", listener: () => void): unknown;
}

/** The slice of mysql2's callback connection a caller's statement is read through. */
export interface CallerConnection extends PacketConnection {
  query(statement: QueryOptions): CallerCommand;
  execute(statement: QueryOptions, values: unknown[], callback: (error: Error | null) => void): CallerCommand;
  readonly stream: { pause(): unknown; resume(): unknown };
  on(event: "error", listener: (error: Error) => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
}

/** One result as mysql2 answers it under `rowsAsArray`: its rows, each in the order of its columns, or its OK packet. */
type DriverResult = unknown[][] | ResultSetHeader;

/** What mysql2 answers a statement with: its result and that one's columns, or a list of each where it has several. */
export interface DriverAnswer {
  readonly rows: DriverResult | DriverResult[];
  readonly fields: FieldPacket[] | undefined | (FieldPacket[] | undefined)[];
}

/** What a cell takes in its row whatever it holds: an empty string, a NULL and a number are not free. */
const CELL_BYTES = 8;

/** About how many bytes the content of `cell` came as, where it takes more than its place in the row. */
function contentBytes(cell: unknown): number {
  if (typeof cell === "string" || Buffer.isBuffer(cell)) return cell.length;
  // A JSON document, or a geometry.
  if (typeof cell === "object" && cell !== null) return JSON.stringify(cell).length;
  return 0;
}

function rowBytes(row: readonly unknown[]): number {
  let bytes = row.length * CELL_BYTES;
  for (const cell of row) bytes += contentBytes(cell);
  return bytes;
}

/** One statement of a caller's, sent as it is made. */
export class CallerStatement implements LargeRowTaker {
  /** The columns of its first result that has any, once the server described them. */
  columns: readonly FieldPacket[] | undefined;

  private readonly queue: RowQueue;
  /** Whether the statement ended, or failed. */
  private over = false;
  private failed = false;
  /** Every result so far, in the server's order, the first one's rows left out: the queue has them. */
  private readonly results: DriverResult[] = [];
  private readonly described: (FieldPacket[] | undefined)[] = [];
  /** The place of the first result with columns among `results`. */
  private first = -1;
  /** Whether anyone will still read that one's rows. */
  private wanted = true;
  /** Whether one of them was too large, so that nobody will. */
  private refused = false;
  /** The row that came last, until `keeps` has looked at it. */
  private last: unknown[] = [];
  /** How many rows of the first result the server sent, read or not. */
  private sent = 0;
  /** How many results with columns came after it. */
  private later = 0;
  /** The rows held of those; undefined once they were let go, and none is held from then on. */
  private aside: { rows: number; bytes: number } | undefined = { rows: 0, bytes: 0 };

  /**
   * Sends `sql` on `core`, with `values` where it has any, through the prepared protocol then. `describe` is handed the
   * columns of each result before mysql2 reads a row of it.
   */
  constructor(
    private readonly core: CallerConnection,
    sql: string,
    values: unknown[] | undefined,
    describe: (fields: FieldPacket[]) => void,
  ) {
    // The socket itself, and not mysql2's own `pause`, which would keep back the packets of what already came: this would
    // then not know which result a large row is of. Read at each call: another one takes its place as TLS begins.
    this.queue = rowQueue({
      pause: () => core.stream.pause(),
      resume: () => core.stream.resume(),
    });
    // mysql2 tells a command without a callback nothing of a connection that is lost, only the connection's listeners.
    core.on("error", this.fail);
    let command: CallerCommand;
    try {
      command = this.send({ sql, rowsAsArray: true }, values);
    } catch (error) {
      // mysql2 refuses some values, as undefined, before it makes a command of them.
      core.off("error", this.fail);
      throw error;
    }
    command.on("fields", (fields) => {
      if (fields !== undefined) describe(fields);
      this.begin(fields);
    });
    command.on("result", (result) => this.take(result));
    command.on("error", (error) => this.settle(error));
    command.on("end", () => this.settle());
  }

  /** Whether the statement ended without a failure. */
  get ended(): boolean {
    return this.over && !this.failed;
  }

  /** Whether the statement ended and every result it has is held, so that `whole` answers them. */
  get isWhole(): boolean {
    return this.ended && this.leftOut === 0;
  }

  /** How many results with columns are held no more: every one after the first, once their rows were let go. */
  get leftOut(): number {
    return this.aside === undefined ? this.later : 0;
  }

  /** How many results with columns came after the first so far, held or not. */
  get laterResults(): number {
    return this.later;
  }

  /** How many rows the first result had. */
  get count(): number {
    return this.sent;
  }

  /** What mysql2 answers the statement with, but for the rows of its results that are not held. */
  get answer(): DriverAnswer {
    const { results, described } = this;
    return results.length === 1 ? { rows: results[0]!, fields: described[0] } : { rows: results, fields: described };
  }

  /**
   * Settles once the statement ended, or once its first result has as many rows here as the queue holds.
   *
   * @throws The statement's failure, as mysql2 reports it.
   */
  firstPart(): Promise<void> {
    return this.queue.filled();
  }

  /** The answer with every row, where it `isWhole` and no row of it was read. */
  async whole(): Promise<DriverAnswer> {
    const { rows } = await this.queue.read();
    if (this.first >= 0) this.results[this.first] = rows as unknown[][];
    return this.answer;
  }

  /** The next rows of the first result, the only ones held from here on, `done` once the statement ended. */
  next(): Promise<RowBatch> {
    this.dropAside();
    return this.queue.read();
  }

  /**
   * Reads the statement to its end and keeps none of its rows. Its failure is thrown here, unless a call threw it
   * already.
   */
  async rest(): Promise<void> {
    this.wanted = false;
    this.dropAside();
    await this.queue.discard();
  }

  passesOver(): boolean {
    const inFirst = this.first === this.results.length - 1;
    if (inFirst && this.wanted) return false;
    if (inFirst) this.sent += 1;
    // By itself it is more than the rows beside the first result's may take.
    else this.dropAside();
    return true;
  }

  announce(bytes: number): void {
    this.queue.announce(bytes);
  }

  keeps(memory: ArrayBufferLike): boolean {
    const row = this.last;
    this.last = [];
    const liesInIt = (cell: unknown): cell is Buffer => Buffer.isBuffer(cell) && cell.buffer === memory;
    let bytes = 0;
    for (const cell of row) if (liesInIt(cell)) bytes += cell.length;
    if (bytes > memory.byteLength / 2) return true;
    // A key beside a large text, for one, which would keep all of it.
    for (const [index, cell] of row.entries()) if (liesInIt(cell)) row[index] = Buffer.from(cell);
    return false;
  }

  refuse(): void {
    this.sent += 1;
    this.wanted = false;
    this.refused = true;
  }

  private send(statement: QueryOptions, values: unknown[] | undefined): CallerCommand {
    if (values === undefined) return this.core.query(statement);
    // mysql2 sends a statement it has prepared before while `execute` runs, and refuses values that do not fit it then,
    // before anyone can listen: that failure needs the callback. The rows, which come later, must not find one.
    const command = this.core.execute(statement, values, (error) => {
      if (error) this.settle(error);
    });
    command.onResult = undefined;
    return command;
  }

  /** A result begins, with its columns where it has any. */
  private begin(fields: FieldPacket[] | undefined): void {
    this.described.push(fields);
    if (fields === undefined) return;
    takesLargeRows(this.core, this);
    this.results.push([]);
    if (this.columns !== undefined) {
      this.later += 1;
      return;
    }
    this.columns = fields;
    this.first = this.results.length - 1;
  }

  /** Takes an OK packet, or a row of the result that began last. */
  private take(result: unknown[] | ResultSetHeader): void {
    if (!Array.isArray(result)) {
      this.results.push(result);
      return;
    }
    this.last = result;
    if (this.first === this.results.length - 1) {
      this.sent += 1;
      if (this.wanted) this.queue.push(result, rowBytes(result));
    } else if (this.aside !== undefined) {
      (this.results.at(-1) as unknown[][]).push(result);
      this.aside.rows += 1;
      this.aside.bytes += rowBytes(result);
      if (this.aside.rows >= ROW_QUEUE_ROWS || this.aside.bytes >= ROW_QUEUE_BYTES) this.dropAside();
    }
  }

  private dropAside(): void {
    if (this.aside === undefined) return;
    this.aside = undefined;
    for (const [index, result] of this.results.entries()) if (Array.isArray(result)) this.results[index] = [];
  }

  /** The command ended, with `error` where the statement failed. */
  private settle(error?: Error): void {
    // The end of a command that failed, or whose connection is lost: that one keeps its listener, for mysql2 may report
    // on it again.
    if (this.over) return;
    this.core.off("error", this.fail);
    if (error !== undefined) {
      this.fail(error);
      return;
    }
    this.end();
    if (this.refused) this.queue.fail(new QueryError(ROW_TOO_LARGE));
    else this.queue.end();
  }

  private readonly fail = (error: Error): void => {
    if (this.over) return;
    this.failed = true;
    this.end();
    this.dropAside();
    this.queue.fail(error);
  };

  private end(): void {
    this.over = true;
    takesLargeRows(this.core, undefined);
  }
}
