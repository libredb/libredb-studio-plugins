/**
 * How far one run of the editor is, and how it is stopped from there.
 *
 * Closing a session ends a read whose rows are coming, and nothing else: a statement the server still works on goes on
 * without it. So such a one is ended by its own number, on a second session: the server's list says what it is ended
 * by, and it is looked for again until the statement answered, since it may not be on the list yet. The statement's own
 * answer decides what is told, never the answer of the kill.
 *
 * Only a stop of this side comes here. A connection that broke starts nothing.
 */
import { hasCode, TdengineError, unsettled } from "./errors";
import { readerOf } from "./reads";
import { CODE } from "./refusals";
import type { Session, StatementAnswer } from "./session";

export type StopReason = "cancelled" | "timeout";

const LOOKUP_EVERY_MS = 100;
const STOP_TIMEOUT_MS = 10_000;
/** The statements the server lists under one number; more than one is not ours to choose from. */
const MAX_STATEMENTS = 100;
const KILL_ID = /^[0-9a-f]{1,8}:[0-9a-f]{1,16}$/;

const STORED = "Rows an INSERT had stored by then stay.";
const LOOK = "so the statement may still run there. Look for it under Sessions.";
const MAY_NOT_END = `This user may not end statements on the server, ${LOOK}`;
const NOT_CONFIRMED = `The server did not confirm the cancel, ${LOOK}`;

/** What a stop is told as, by how the statement ended and why it was stopped. */
const TOLD: Readonly<Record<"unsent" | "read" | "killed", Readonly<Record<StopReason, string>>>> = {
  unsent: {
    cancelled: "The statement was cancelled before it was sent.",
    timeout: "The time of the statement was over before it was sent.",
  },
  read: {
    cancelled: "The statement was cancelled, and its rows are no longer read.",
    timeout: "The statement took longer than its time, and its rows are no longer read.",
  },
  killed: {
    cancelled: `The server ended the statement. ${STORED}`,
    timeout: `The statement took longer than its time, and the server ended it. ${STORED}`,
  },
};

interface Stopping {
  readonly reason: StopReason;
  readonly told: Promise<boolean>;
  readonly tell: (stopped: boolean) => void;
}

export interface StoppableOptions {
  /** The number the statement is sent under, by which the server lists it. */
  readonly number: number;
  /** Whether the connection sends writes, so a statement without an answer may have been one. */
  readonly writes: boolean;
  /** Opens a session beside the run's own. */
  readonly openSecond: (signal: AbortSignal) => Promise<Session>;
}

export class StoppableRun {
  #stage: "unsent" | "sent" | "rows" | "over" = "unsent";
  #session: Session | undefined;
  #stopping: Stopping | undefined;
  /** What the run is told where a stop gave up on it. */
  #unconfirmed: TdengineError | undefined;
  readonly #opening = new AbortController();
  readonly #second = new AbortController();

  constructor(private readonly options: StoppableOptions) {}

  /** Ends the opening of the run's session. */
  get opening(): AbortSignal {
    return this.#opening.signal;
  }

  /** Sends the statement on `session` and answers what the server did, a stop that came meanwhile among it. */
  async send(session: Session, statement: string): Promise<StatementAnswer> {
    if (this.#stage === "over") {
      const reason = this.#opening.signal.reason as TdengineError;
      session.end(reason);
      throw reason;
    }
    this.#session = session;
    this.#stage = "sent";
    try {
      const answer = await session.statement(statement, this.options.number);
      return this.#answered(session, answer);
    } catch (error) {
      if (this.#stage !== "sent") throw error;
      throw this.#failed(error);
    }
  }

  /** The run is over: a stop that comes later finds nothing to stop. */
  end(): void {
    this.#stage = "over";
  }

  /** Stops the run and answers whether it was: false for one that finished first or that may still run. */
  stop(reason: StopReason): Promise<boolean> {
    if (this.#stopping !== undefined) return this.#stopping.told;
    if (this.#stage === "over") return Promise.resolve(false);
    const { promise: told, resolve: tell } = Promise.withResolvers<boolean>();
    this.#stopping = { reason, told, tell };
    if (this.#stage === "sent") void this.#endOnServer();
    else {
      const [how, end] =
        this.#stage === "unsent"
          ? (["unsent", (failure: TdengineError) => this.#opening.abort(failure)] as const)
          : (["read", (failure: TdengineError) => this.#session?.end(failure)] as const);
      this.#stage = "over";
      end(new TdengineError(reason, TOLD[how][reason]));
      tell(true);
    }
    return told;
  }

  #answered(session: Session, answer: StatementAnswer): StatementAnswer {
    const stopping = this.#stopping;
    this.#stage = "head" in answer && stopping === undefined ? "rows" : "over";
    if (stopping === undefined) return answer;
    this.#second.abort();
    if ("affected" in answer) {
      stopping.tell(false);
      return answer;
    }
    const failure = new TdengineError(stopping.reason, TOLD.read[stopping.reason]);
    session.end(failure);
    stopping.tell(true);
    throw failure;
  }

  #failed(error: unknown): unknown {
    const stopping = this.#stopping;
    this.#stage = "over";
    this.#second.abort();
    if (stopping !== undefined && hasCode(error, CODE.killed)) {
      stopping.tell(true);
      return new TdengineError(stopping.reason, TOLD.killed[stopping.reason], CODE.killed);
    }
    stopping?.tell(false);
    const answered = !(error instanceof TdengineError) || error.code !== undefined || error === this.#unconfirmed;
    return answered || !this.options.writes ? error : unsettled(error);
  }

  /** Gives the statement up: its session is closed, and the run is told `sentence`. */
  #giveUp(sentence: string): void {
    if (this.#stage !== "sent") return;
    this.#unconfirmed = new TdengineError("connection", sentence);
    this.#session?.end(this.#unconfirmed);
  }

  async #endOnServer(): Promise<void> {
    const { signal } = this.#second;
    const time = setTimeout(() => {
      this.#giveUp(NOT_CONFIRMED);
      this.#second.abort();
    }, STOP_TIMEOUT_MS);
    try {
      const session = await this.options.openSecond(signal);
      const close = (): void => session.end(new TdengineError("cancelled", "The stop is over."));
      signal.addEventListener("abort", close, { once: true });
      if (signal.aborted) close();
      try {
        while (this.#stage === "sent") {
          await this.#kill(session);
          await new Promise((resolve) => setTimeout(resolve, LOOKUP_EVERY_MS));
        }
      } finally {
        close();
      }
    } catch (error) {
      this.#giveUp(hasCode(error, CODE.mayNot, CODE.mayNotOrMissing) ? MAY_NOT_END : NOT_CONFIRMED);
    } finally {
      clearTimeout(time);
    }
  }

  /** Asks the server once to end what it lists under the run's number. */
  async #kill(session: Session): Promise<void> {
    const { rows } = await readerOf(session)(
      `SELECT kill_id FROM performance_schema.perf_queries WHERE query_id = ${this.options.number}`,
      MAX_STATEMENTS,
    );
    for (const [id] of rows) {
      if (typeof id !== "string" || !KILL_ID.test(id) || this.#stage !== "sent") continue;
      try {
        await session.statement(`KILL QUERY '${id}'`);
      } catch (error) {
        // The statement ended by itself between the two.
        if (!hasCode(error, CODE.noConnection)) throw error;
      }
    }
  }
}
