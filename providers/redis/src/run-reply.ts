/**
 * The reply of one run's command, read from its connection as the host asks for its rows.
 *
 * The rows go into the SDK's row queue as the reply's parts come (replies.ts), and the queue's waits are the socket's:
 * while its rows are not asked for, nothing more is read and the server keeps the rest. A reply that ends within the
 * first part is answered whole. A value that is large by itself is announced before it is read, and a row that takes
 * more than `ROW_MAX_BYTES` is not handed on, and mostly not even read: the command has run, so its run says that, and
 * what to ask for instead.
 *
 * Redis runs a command to its end before it answers, so what the host does not ask for costs nothing but its reading.
 * That is dropped as it comes while the connection may still be used again (`RunConnection.spent`), and otherwise the
 * connection is closed.
 */
import {
  BATCH_MAX_BYTES,
  encodedRowBytes,
  type ExecuteAnswer,
  PAGE_MAX_BYTES,
  readerSource,
  type ResultSource,
  type RowBatch,
  type RowQueue,
  rowQueue,
  rowsSource,
  type Warning,
} from "@libredb/provider-sdk/calls";
import { Command, type Redis } from "ioredis";
import { isServerErrorReply, redisError } from "./client";
import { commandWord } from "./command-text";
import { QueryError, RefusedBeforeSendError, toThrown } from "./kinds";
import { ReplyRows, type RowTaker } from "./replies";
import type { ReplyValue } from "./resp";
import type { LeftOpen, RunConnection, RunConnections, RunSink } from "./run-connections";
import { type CallTime, stoppedError } from "./time";

const MIB = 1_048_576;

/** The most one row may take: a page of the answer, which no larger one fits. */
export const ROW_MAX_BYTES = PAGE_MAX_BYTES;

/**
 * The commands ioredis answers from what they changed of its own subscriptions, one reply for each channel, so it needs
 * those replies itself. They hold a name and a count.
 */
const DRIVER_COUNTED: ReadonlySet<string> = new Set(["UNSUBSCRIBE", "PUNSUBSCRIBE", "SUNSUBSCRIBE"]);

/** The sentence of a run whose scope left something open on a connection that is gone: without it nothing may run. */
const GONE: Readonly<Record<LeftOpen, string>> = {
  MULTI: "The connection this MULTI was open on is closed, and Redis dropped what it had queued, so nothing was sent.",
  WATCH: "The connection the keys were watched on is closed, so Redis watches them no more, and nothing was sent.",
};

/** What a `WATCH` is answered with: one sent alone guards nothing. */
const WATCHED: Warning = {
  message:
    "The keys are watched only until this run ends, so this WATCH guards no later run. A script sent with EVAL reads and writes its keys in one step.",
};

/** What `word` leaves open on a connection that had `before` open, once the server took it. */
function openAfter(word: string, before: LeftOpen | undefined): LeftOpen | undefined {
  switch (word) {
    case "MULTI":
      return "MULTI";
    case "WATCH":
      // Taken only where no MULTI is open: one that was has ended.
      return "WATCH";
    case "UNWATCH":
      return before === "WATCH" ? undefined : before;
    case "EXEC":
    case "DISCARD":
      return undefined;
    default:
      return before;
  }
}

/**
 * Sends a command whose reply is answered in bytes. The driver's `callBuffer` takes the arguments one by one, and Node's
 * stack holds about 100,000 of them. A command that the driver cannot send fails as one without a reply does.
 */
async function send(client: Redis, command: string, args: readonly string[]): Promise<unknown> {
  return client.sendCommand(new Command(command, [...args], { replyEncoding: null }));
}

function rowTooLarge(bytes: number): QueryError {
  return new QueryError(
    `The command ran, and a row of its reply takes ${Math.ceil(bytes / MIB)} MiB or more, where at most ${ROW_MAX_BYTES / MIB} MiB of one row are read. Ask for less at once: a part of a value with GETRANGE, a smaller range, or SCAN, HSCAN, SSCAN or ZSCAN with a smaller COUNT.`,
  );
}

/** One command on `connection`, from its sending to the end of its reply. */
class RunReply implements RunSink, RowTaker {
  private readonly rows: ReplyRows;
  private readonly queue: RowQueue;
  private readonly warnings: readonly Warning[];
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
    const { leftOpen } = connection;
    const open = openAfter(word, leftOpen);
    // A command that ends what was open does so whatever becomes of its reply, unless the server refuses it.
    if (open === undefined) connection.leftOpen = undefined;
    this.warnings = word === "WATCH" ? [WATCHED] : [];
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
    void send(client, command, args).then(
      (reply) => {
        if (driverCounted) {
          this.told(() => {
            this.rows.wants(0);
            // The driver's count is a number where a reply's integer is its digits.
            this.rows.value(String(reply));
          });
        }
        connection.leftOpen = open;
        over();
      },
      (error: unknown) => {
        this.fail(redisError(connection.hold, error));
        // One it refused may have ended a `MULTI` or not: the scope's end asks.
        if (isServerErrorReply(error)) connection.leftOpen = leftOpen;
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
    // In the answer a control character takes six bytes, so what a large row takes there is measured.
    const size = bytes < BATCH_MAX_BYTES ? bytes : encodedRowBytes(cells);
    if (size > ROW_MAX_BYTES) return this.refuseRow(size);
    this.begun = true;
    this.next = "unsaid";
    this.queue.push(cells, size);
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
      warnings: this.warnings,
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
   * come as soon as the run was told to have failed, finds what was left open only on a connection that was given back.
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
      if (this.connection.leftOpen !== undefined) this.cut();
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
  if (connection.leftOpen !== undefined && !connection.usable) {
    given();
    throw new RefusedBeforeSendError(GONE[connection.leftOpen]);
  }
  return new RunReply(connection, call, command, args, given).answer(started);
}
