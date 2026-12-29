/**
 * The runs of one connection. A run is one statement of the user's from its first request until nothing of it is left
 * to be told: its result closed, or its end known. A cancel ends the run it names and no other.
 *
 * Whatever stops a run first, the lane it is in ends it at the server once and in one way, and everybody who asks, the
 * run's own answer and a cancel alike, is told the same end. An end the server has not confirmed in nine seconds is
 * told as that, and its ending goes on behind the answer.
 */
import { refusedBeforeSend, SpannerError } from "./errors";
import { pause, within } from "./wait";

/**
 * The longest a stop waits for the statement's end. Studio waits ten seconds more than a statement's own time, so the
 * package's own sentence arrives before Studio's.
 */
export const END_WAIT_MS = 9_000;
export const MAX_RUNNING = 4;
/** How many runs may still be ending behind their answers, and how many stopped ones are kept by name. */
const MAX_BEHIND = 64;

/** What stopped a run: the user, the connection's close, the time, or a caller that went away. */
export type StopCause = "cancel" | "close" | "time" | "caller";

/** How a run ended. */
export interface Ending {
  /** Whether a stop ended the statement and the server confirmed it, or it was never sent. */
  readonly stopped: boolean;
  /** What is told of a run that was stopped. */
  readonly sentence?: string;
  /** The wait was over first: the end is not known, and the statement may still be ending. */
  readonly isLate?: true;
}

export const RUN_SENTENCES = Object.freeze({
  tooMany: "Four statements run on this connection already. Wait for one to end or cancel it. Nothing was sent.",
  tooManyBehind: "Many stopped statements are still ending on this connection. Wait a moment. Nothing was sent.",
  sameName: "A run of this name is already running on this connection. Nothing was sent.",
  closed: "The connection was closed. Nothing was sent.",
  neverSent: "The statement was cancelled before it was sent.",
});

/** The end of a stopped run, thrown through the lane it was in. */
export class StoppedRun extends Error {
  constructor(readonly ending: Required<Pick<Ending, "stopped" | "sentence">>) {
    super(ending.sentence);
    this.name = "StoppedRun";
  }
}

export const stoppedRun = (stopped: boolean, sentence: string): StoppedRun => new StoppedRun({ stopped, sentence });

export class Run {
  private readonly stopper = new AbortController();
  private readonly ending = Promise.withResolvers<Ending>();
  private readonly told = Promise.withResolvers<Ending>();
  private readonly known = new AbortController();
  /** What stopped the run first. */
  cause: StopCause | undefined;
  /** What is told where the end is not known in time; the lane keeps it to the step it is at. */
  late = "Spanner has not confirmed the end of the statement.";

  constructor(private readonly waitMs = END_WAIT_MS) {}

  /** Fires with the first stop. */
  get stopping(): AbortSignal {
    return this.stopper.signal;
  }

  /** The end as it is known. */
  get ended(): Promise<Ending> {
    return this.ending.promise;
  }

  /** The end as it is told: the known one, or what `late` says once the wait behind a stop is over. */
  get settled(): Promise<Ending> {
    return this.told.promise;
  }

  stop(cause: StopCause): void {
    if (this.known.signal.aborted || this.stopping.aborted) return;
    this.cause = cause;
    this.stopper.abort();
    void pause(this.waitMs, this.known.signal).then(() =>
      this.told.resolve({ stopped: false, sentence: this.late, isLate: true }),
    );
  }

  /** The statement ended so, and no later end counts. */
  over(ending: Ending): void {
    if (this.known.signal.aborted) return;
    this.told.resolve(ending);
    this.ending.resolve(ending);
    this.known.abort();
  }

  /** Stops the run and answers whether a stop ended it; an earlier one counts as this one. */
  async cancel(): Promise<boolean> {
    this.stop("cancel");
    return (await this.settled).stopped;
  }
}

export class Runs {
  private readonly named = new Map<string, Run>();
  private readonly open = new Set<Run>();
  /** The runs whose end was told and is not known yet. */
  private readonly behind = new Set<Run>();
  /**
   * The last runs that were stopped and are over. Studio ends a run by its call's signal and sends the cancel behind
   * it, so the run may be over when the cancel asks what became of it.
   */
  private readonly stopped = new Map<string, Run>();
  private closed = false;

  constructor(private readonly waitMs = END_WAIT_MS) {}

  /** How many runs are not over, those that end behind their answers among them. */
  get size(): number {
    return this.open.size + this.behind.size;
  }

  start(runId: string | undefined): Run {
    if (this.closed) throw new SpannerError("connection", RUN_SENTENCES.closed);
    if (runId !== undefined && this.named.has(runId)) throw refusedBeforeSend(RUN_SENTENCES.sameName);
    if (this.open.size >= MAX_RUNNING) throw new SpannerError("pool-exhausted", RUN_SENTENCES.tooMany);
    if (this.behind.size >= MAX_BEHIND) throw new SpannerError("pool-exhausted", RUN_SENTENCES.tooManyBehind);
    const run = new Run(this.waitMs);
    this.open.add(run);
    if (runId !== undefined) {
      this.named.set(runId, run);
      this.stopped.delete(runId);
    }
    void run.settled.then(() => {
      this.open.delete(run);
      this.behind.add(run);
      if (runId === undefined) return;
      this.named.delete(runId);
      if (run.cause !== undefined) this.remember(runId, run);
    });
    // Behind the settling above, so a run that is told and known at once is in neither set.
    void run.ended.then(() => run.settled).then(() => this.behind.delete(run));
    return run;
  }

  /** Whether the run of this name was there and a stop ended it. */
  async cancel(runId: string): Promise<boolean> {
    return (await (this.named.get(runId) ?? this.stopped.get(runId))?.cancel()) ?? false;
  }

  /** Stops every run, admits no other, and waits a bounded time for their ends. */
  async close(): Promise<void> {
    this.closed = true;
    const left = [...this.open, ...this.behind];
    for (const run of this.open) run.stop("close");
    await within(this.waitMs, Promise.all(left.map((run) => run.ended)));
  }

  private remember(runId: string, run: Run): void {
    this.stopped.set(runId, run);
    if (this.stopped.size > MAX_BEHIND) this.stopped.delete(this.stopped.keys().next().value as string);
  }
}
