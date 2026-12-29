/**
 * The runs of one session. A run holds one statement until its result is closed, so a cancel ends the run it names and
 * no other. What ends a run is told apart, since a cancel, a time that ran out and a close say different things.
 *
 * A statement can outlive the call that started it: whoever stops it waits a bounded time for its end and leaves the
 * rest to go on behind the answer. A close of the session waits as long, and the client is closed after the last one.
 */
import { MAX_STATEMENTS } from "./client";
import { DatabricksError, refusedBeforeSend } from "./errors";
import type { Ending } from "./statement";
import { within } from "./wait";

/**
 * The longest a cancel, a close or a call whose time ran out waits for the end of a statement. Studio waits ten
 * seconds more than a statement's own time, so the package's own sentence arrives before Studio's.
 */
export const END_WAIT_MS = 9_000;
/** How many stopped runs are kept by name after their end, for a cancel that arrives behind it. */
const MAX_STOPPED = 64;

/** What ended a run: the user, the connection's close, the time, or a caller that went away. */
export type StopCause = "cancel" | "close" | "time" | "caller";

const TOO_MANY = "Four statements run on this connection already. Wait for one to end or cancel it. Nothing was sent.";
const SAME_NAME = "A run of this name is already running on this connection. Nothing was sent.";
const CLOSED = "The connection was closed. Nothing was sent.";

export class Run {
  private readonly statementStop = new AbortController();
  private readonly readingStop = new AbortController();
  private readonly ending = Promise.withResolvers<Ending | undefined>();
  private followed = false;
  private isOver = false;
  /** The statement's id once the server named it. */
  id: string | undefined;
  /** Whether the statement still waited for its warehouse when its state was last read. */
  pending = false;
  /** What stopped the statement first, or undefined while nothing has. */
  cause: StopCause | undefined;

  constructor(private readonly forget: () => void) {}

  /** Fires with a stop that comes before the statement is over. */
  get stopping(): AbortSignal {
    return this.statementStop.signal;
  }

  /** Fires with a stop that comes once the statement is over and its rows are read. */
  get reading(): AbortSignal {
    return this.readingStop.signal;
  }

  /** Resolves with the end of the statement, and with undefined for one that failed, which `execute` says. */
  get ended(): Promise<Ending | undefined> {
    return this.ending.promise;
  }

  /** Takes the statement. */
  async follow(statement: Promise<Ending>): Promise<Ending> {
    this.followed = true;
    try {
      const ending = await statement;
      this.over(ending);
      return ending;
    } catch (error) {
      this.over(undefined);
      throw error;
    }
  }

  /** Ends the statement, or the reading of its rows where it is over. */
  stop(cause: StopCause): void {
    if (this.isOver) return this.readingStop.abort();
    this.cause ??= cause;
    this.statementStop.abort();
  }

  /**
   * Whether a stop ended the statement: Databricks says so, or it was never sent. One that was over before anything
   * stopped it was not, and an earlier stop, such as the caller's own signal, counts as this one.
   */
  async cancel(): Promise<boolean> {
    this.stop("cancel");
    const ending = await within(END_WAIT_MS, this.ended);
    if (ending?.kind === "never-sent") return true;
    return ending?.kind === "over" && ending.stopped && ending.execution.state === "CANCELED";
  }

  /** Lets go of the run's name; its statement, where it still ends behind the answer, goes on. */
  end(): void {
    if (!this.followed) this.over({ kind: "never-sent" });
    this.forget();
  }

  private over(ending: Ending | undefined): void {
    this.isOver = true;
    this.ending.resolve(ending);
  }
}

export class Runs {
  private readonly named = new Map<string, Run>();
  private readonly open = new Set<Run>();
  /** The runs whose statement is not over, one that still ends behind its answer among them. */
  private readonly running = new Set<Promise<unknown>>();
  /**
   * The last runs that were stopped and are over. Studio ends a run by its call's signal and sends the cancel behind
   * it, so the run may be over when the cancel asks what became of it.
   */
  private readonly stopped = new Map<string, Run>();
  private closed = false;

  start(runId: string | undefined): Run {
    if (this.closed) throw new DatabricksError("connection", CLOSED);
    if (runId !== undefined && this.named.has(runId)) throw refusedBeforeSend(SAME_NAME);
    if (this.running.size >= MAX_STATEMENTS) throw new DatabricksError("pool-exhausted", TOO_MANY);
    const run = new Run(() => {
      this.open.delete(run);
      if (runId === undefined || this.named.get(runId) !== run) return;
      this.named.delete(runId);
      if (run.cause !== undefined) this.remember(runId, run);
    });
    this.open.add(run);
    if (runId !== undefined) {
      this.named.set(runId, run);
      this.stopped.delete(runId);
    }
    const ended: Promise<unknown> = run.ended.then(() => this.running.delete(ended));
    this.running.add(ended);
    return run;
  }

  /** Whether the run of this name was there and its statement was ended by a stop. */
  async cancel(runId: string): Promise<boolean> {
    return (await (this.named.get(runId) ?? this.stopped.get(runId))?.cancel()) ?? false;
  }

  /** Stops every run, admits no other, and resolves once no statement of the session is out. */
  async close(): Promise<void> {
    this.closed = true;
    for (const run of this.open) run.stop("close");
    await Promise.all(this.running);
  }

  private remember(runId: string, run: Run): void {
    this.stopped.set(runId, run);
    if (this.stopped.size > MAX_STOPPED) this.stopped.delete(this.stopped.keys().next().value as string);
  }
}
