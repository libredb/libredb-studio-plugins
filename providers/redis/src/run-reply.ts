/**
 * The reply of one run's command, read from its connection as the host asks for its rows.
 *
 * The rows go into the SDK's row queue as the reply's parts come (replies.ts), and the queue's waits are the socket's:
 * while its rows are not asked for, nothing more is read and the server keeps the rest. A reply that ends within the
 * first part is answered whole. A value that is large by itself is announced before it is read, and a row that takes
 * more than `ROW_MAX_BYTES` is not read at all: the command has run, so its run says that, and what to ask for instead.
 *
 * Redis runs a command to its end before it answers, so what the host does not ask for costs nothing but its reading.
 * That is dropped as it comes while the connection may still be used again (`RunConnection.spent`), and otherwise the
 * connection is closed.
 */
import {
  type ExecuteAnswer,
  readerSource,
  type ResultSource,
  type RowBatch,
  type RowQueue,
  rowQueue,
  rowsSource,
} from "@libredb/provider-sdk/calls";
import { isServerErrorReply, redisError } from "./client";
import { commandWord } from "./command-text";
import { QueryError, RefusedBeforeSendError, toThrown } from "./kinds";
import { ReplyRows, type RowTaker } from "./replies";
import type { ReplyValue } from "./resp";
import type { RunConnection, RunConnections, RunSink } from "./run-connections";
import { type CallTime, stoppedError } from "./time";

const MIB = 1_048_576;

/** The most one row may take of a reply: a value's bytes, and `VALUE_BYTES` more for each in a list inside a list. */
export const ROW_MAX_BYTES = 64 * MIB;

/**
 * The commands ioredis answers from what they changed of its own subscriptions, one reply for each channel, so it needs
 * those replies itself. They hold a name and a count.
 */
const DRIVER_COUNTED: ReadonlySet<string> = new Set(["UNSUBSCRIBE", "PUNSUBSCRIBE", "SUNSUBSCRIBE"]);

/** The sentence of a run in a scope whose open `MULTI` is gone with its connection: outside of it nothing may run. */
const MULTI_GONE =
  "The connection this MULTI was open on is closed, and Redis dropped what it had queued, so nothing was sent.";

function rowTooLarge(bytes: number): QueryError {
  return new QueryError(
    `The command ran, and a row of its reply takes ${Math.ceil(bytes / MIB)} MiB or more, where at most ${ROW_MAX_BYTES / MIB} MiB of one row are read. Ask for less at once: a part of a value with GETRANGE, a smaller range, or SCAN, HSCAN, SSCAN or ZSCAN with a smaller COUNT.`,
  );
}

/** One command on `connection`, from its sending to the end of its reply. */
class RunReply implements RunSink, RowTaker {
  private readonly rows: ReplyRows;
  private readonly queue: RowQueue;
  /** Whether what still comes of the reply is dropped: it failed, or its reader is done with it. */
  private dropped = false;
  /** Whether the reader is done with the reply. */
  private closing = false;
  /** Whether a row was handed on. */
  private begun = false;
  /** Of the row that comes: whether its size was said, and whether it was asked for then. */
  private next: "unsaid" | "said" | "asked" = "unsaid";
  /** The failure of a row too large to read, told once the rows before it were read. */
  private tooLarge: QueryError | undefined;
  /** Gives the connection back, the first time it is called. */
  private readonly leave: () => void;

  constructor(
    private readonly connection: RunConnection,
    private readonly call: CallTime,
    command: string,
    args: readonly string[],
    given: () => void,
  ) {
    const { client } = connection.hold;
    const word = commandWord(command);
    const { inMulti } = connection;
    // It ends the `MULTI`, whatever becomes of its reply, unless the server refuses it.
    if (word === "EXEC" || word === "DISCARD") connection.inMulti = false;
    this.rows = new ReplyRows(command, args, this);
    this.queue = rowQueue({ pause: () => client.stream.pause(), resume: () => this.readOn() });
    const stop = (): void => {
      this.fail(stoppedError(call, "command"));
      this.cut();
    };
    let left = false;
    this.leave = () => {
      if (left) return;
      left = true;
      call.signal.removeEventListener("abort", stop);
      given();
    };
    /** The reply ended, or its connection did. */
    const over = (): void => {
      // A row too large to read is still to be told, to whoever asks for it.
      if (this.tooLarge === undefined) this.queue.end();
      this.leave();
    };
    const driverCounted = DRIVER_COUNTED.has(command);
    if (!driverCounted) connection.sink = this;
    call.signal.addEventListener("abort", stop, { once: true });
    void client.callBuffer(command, ...args).then(
      (reply) => {
        if (driverCounted) {
          this.told(() => {
            this.rows.wants(0);
            // The driver's count is a number where a reply's integer is its digits.
            this.rows.value(String(reply));
          });
        }
        if (word === "MULTI") connection.inMulti = true;
        over();
      },
      (error: unknown) => {
        this.fail(redisError(connection.hold, error));
        // One it refused may have ended the `MULTI` or not: the scope's end asks.
        if (isServerErrorReply(error)) connection.inMulti = inMulti;
        else this.cut();
        over();
      },
    );
  }

  list(count: number): void {
    this.told(() => this.rows.list(count));
  }

  listEnd(): void {
    this.told(() => this.rows.listEnd());
  }

  wants(bytes: number): boolean {
    return this.told(() => this.rows.wants(bytes)) === true;
  }

  value(value: ReplyValue): void {
    this.told(() => this.rows.value(value));
  }

  chunkRead(): void {
    if (this.dropped && this.connection.spent) this.cut();
  }

  row(cells: readonly unknown[], bytes: number): void {
    this.begun = true;
    this.next = "unsaid";
    this.queue.push(cells, bytes);
  }

  large(bytes: number): boolean {
    if (bytes > ROW_MAX_BYTES) {
      this.refuseRow(bytes);
      return false;
    }
    // A reply whose columns nobody can say yet is not answered before they are.
    if (this.rows.fields.length > 0) this.sayNext(bytes);
    return true;
  }

  /** The answer, once the reply ended or its first part is here. */
  async answer(started: number): Promise<ExecuteAnswer> {
    await this.queue.filled();
    return {
      results: [this.queue.ended ? await this.whole() : this.source()],
      warnings: [],
      executionTimeMs: this.call.now() - started,
      pageApplied: false,
    };
  }

  private async whole(): Promise<ResultSource> {
    const { rows } = await this.queue.read();
    const { fields, rowCount } = this.rows;
    return rowsSource(columnsOf(fields), this.filledUp(rows), rowCount);
  }

  private source(): ResultSource {
    const { fields, rowCount, widens } = this.rows;
    let known = fields.length;
    const read = async (): Promise<RowBatch> => {
      const batch = await this.queue.read().catch(rethrown);
      const added = batch.rows.length > 0 ? this.rows.fields.slice(known) : [];
      known += added.length;
      return {
        ...batch,
        rows: this.filledUp(batch.rows),
        ...(added.length > 0 ? { newColumns: columnsOf(added) } : {}),
      };
    };
    return readerSource(
      columnsOf(fields),
      { read, close: () => this.close().catch(rethrown) },
      { rowCount, runsWhole: true, ...(widens ? { sparseRows: true as const } : {}) },
    );
  }

  /** `rows` with an empty cell in each column that came after them. */
  private filledUp(rows: readonly (readonly unknown[])[]): readonly (readonly unknown[])[] {
    if (!this.rows.widens) return rows;
    const { length } = this.rows.fields;
    return rows.map((row) =>
      row.length === length ? row : [...row, ...new Array<string>(length - row.length).fill("")],
    );
  }

  /** The reader is done: what is left of the reply is dropped, or its connection closed. */
  private async close(): Promise<void> {
    this.closing = true;
    this.dropped = true;
    // The caller of a call that was stopped knows that, and its connection is closed.
    if (this.call.signal.aborted) return;
    if (!this.queue.ended && this.connection.spent) this.cut();
    await this.queue.discard();
  }

  /** Says the size of the row that comes, once: one with a list inside a list grows as it is read. */
  private sayNext(bytes: number): void {
    if (this.next !== "unsaid") return;
    this.next = "said";
    this.queue.announce(bytes);
  }

  /** Goes on reading, for the rows that were waited with are asked for, or nobody waits for them any more. */
  private readOn(): void {
    if (this.next === "said") this.next = "asked";
    if (this.tooLarge === undefined) this.connection.hold.client.stream.resume();
    else if (this.closing) this.queue.end();
    else this.queue.fail(this.tooLarge);
  }

  /** The row that comes takes too much: that is told now, or once it is asked for where an answer began before it. */
  private refuseRow(bytes: number): void {
    const error = rowTooLarge(bytes);
    if (this.next === "said" || (this.begun && this.next === "unsaid")) {
      this.dropped = true;
      this.tooLarge = error;
      this.sayNext(bytes);
    } else {
      this.fail(error);
    }
    this.cut();
  }

  /**
   * Closes the connection in the middle of the run and gives it back at once: the end of the run's scope, which may
   * come as soon as the run was told to have failed, finds an open `MULTI` only on a connection that was given back.
   */
  private cut(): void {
    this.connection.close();
    this.leave();
  }

  private fail(error: unknown): void {
    if (this.dropped) return;
    this.dropped = true;
    this.queue.fail(error);
  }

  /** Has the rows take a part of the reply, unless it is dropped. One that they cannot read fails the run. */
  private told<Answer>(take: () => Answer): Answer | undefined {
    if (this.dropped) return undefined;
    try {
      return take();
    } catch (error) {
      this.fail(redisError(this.connection.hold, error));
      if (this.connection.inMulti) this.cut();
      return undefined;
    }
  }
}

/** What the host is told of a failure after the answer began: `execute` words only its own. */
function rethrown(error: unknown): never {
  throw toThrown(error);
}

const columnsOf = (fields: readonly string[]) => fields.map((name) => ({ name }));

/** Runs one command on a connection of its own and answers its reply, read as it is asked for. */
export async function runCommand(
  connections: RunConnections,
  command: string,
  args: readonly string[],
  scope: string | undefined,
  call: CallTime,
): Promise<ExecuteAnswer> {
  const started = call.now();
  const connection = await connections.take(scope, call);
  const given = (): void => connections.giveBack(connection, scope);
  if (call.signal.aborted) {
    given();
    throw stoppedError(call, "connect");
  }
  if (connection.inMulti && !connection.usable) {
    given();
    throw new RefusedBeforeSendError(MULTI_GONE);
  }
  return new RunReply(connection, call, command, args, given).answer(started);
}
