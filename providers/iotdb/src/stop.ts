/**
 * How far one run of the editor is, and how it is stopped from there.
 *
 * Between two parts the server lets go of a result as the session says so. A statement it still works on goes on
 * without its session, so such a one is ended by its own number, on a second session: the server's list names the
 * statement that ends in this run's mark, and it is looked for again until the statement answered, since it may not be
 * on the list yet. The statement's own answer decides what is told, never the answer of the kill.
 *
 * Only a stop of this side comes here. A connection that broke starts nothing.
 */
import { hasCode, IotdbError, MAY_HAVE_RUN, unsettled } from "./errors";
import { readerOf } from "./reads";
import { CODE, STORED } from "./refusals";
import type { Asked, Part, ResultHead, Session, StatementAnswer } from "./session";

export type StopReason = "cancelled" | "timeout";

const LOOKUP_EVERY_MS = 50;
const STOP_TIMEOUT_MS = 10_000;
/** What one statement of a stop may take on the server. */
const LOOKUP_TIMEOUT_MS = 10_000;
const QUERY_ID = /^[0-9]{8}_[0-9]{6}_[0-9]{1,12}_[0-9]{1,6}$/;

const MAY_NOT_END = "This user may not end statements on this server.";
const NOT_CONFIRMED = "The server did not confirm the cancel.";
const PART_STORED = "Part of it may have been stored.";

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
    cancelled: "The server ended the statement.",
    timeout: "The statement took longer than its time, and the server ended it.",
  },
};

interface Stopping {
  readonly reason: StopReason;
  readonly told: Promise<boolean>;
  readonly tell: (stopped: boolean) => void;
}

export interface StoppableOptions {
  /** The end of the statement's text, by which the server's list tells it from every other one. */
  readonly mark: string;
  /** Whether the statement is one that may change something. */
  readonly writes: boolean;
  /** Opens a session beside the run's own. */
  readonly openSecond: (signal: AbortSignal) => Promise<Session>;
}

export class StoppableRun {
  /**
   * `asked` is a statement or a request for a part that was handed over whole and is not answered; `rows` is a result
   * between two parts.
   */
  #stage: "unsent" | "asked" | "rows" | "over" = "unsent";
  #session: Session | undefined;
  #head: ResultHead | undefined;
  #timeoutMs = 0;
  #stopping: Stopping | undefined;
  /** What the run is told where a stop gave up on it. */
  #unconfirmed: IotdbError | undefined;
  readonly #opening = new AbortController();
  readonly #second = new AbortController();

  constructor(private readonly options: StoppableOptions) {}

  /** Ends the opening of the run's session. */
  get opening(): AbortSignal {
    return this.#opening.signal;
  }

  /** Sends the statement on `session` and answers what the server did, a stop that came meanwhile among it. */
  async send(session: Session, text: string, asked: Omit<Asked, "onSent">): Promise<StatementAnswer> {
    this.#session = session;
    this.#timeoutMs = asked.timeoutMs;
    if (this.#stage === "over") {
      const reason = this.#opening.signal.reason as IotdbError;
      session.end(reason);
      throw reason;
    }
    let answer: StatementAnswer;
    try {
      answer = await session.statement(text, {
        ...asked,
        onSent: () => {
          if (this.#stage === "unsent") this.#stage = "asked";
        },
      });
    } catch (error) {
      throw this.#failed(error);
    }
    // A write has no rows to stop, and a result whose first part is its last one is over on the server.
    if ("done" in answer || !answer.head.first.more) {
      this.#over(false);
      return answer;
    }
    this.#head = answer.head;
    this.#answered();
    return answer;
  }

  /** Asks for the next part of the result. */
  async part(fetchSize: number): Promise<Part> {
    const [session, head] = [this.#session!, this.#head!];
    if (this.#stage === "rows") this.#stage = "asked";
    let part: Part;
    try {
      part = await session.part(head, { fetchSize, timeoutMs: this.#timeoutMs });
    } catch (error) {
      throw this.#failed(error);
    }
    this.#answered();
    if (!part.more) this.#over(false);
    return part;
  }

  /** The run is over: a stop that comes later finds nothing to stop. */
  end(): void {
    if (this.#stage !== "over") this.#over(false);
  }

  /** Stops the run and answers whether it was: false for one that finished first or that may still run. */
  stop(reason: StopReason): Promise<boolean> {
    if (this.#stopping !== undefined) return this.#stopping.told;
    if (this.#stage === "over") return Promise.resolve(false);
    const { promise: told, resolve: tell } = Promise.withResolvers<boolean>();
    this.#stopping = { reason, told, tell };
    if (this.#stage === "asked") void this.#endOnServer();
    else {
      const failure = new IotdbError(
        reason,
        this.#stage === "unsent" ? TOLD.unsent[reason] : this.#withStored(TOLD.read[reason]),
      );
      this.#opening.abort(failure);
      this.#session?.end(failure, this.#head);
      this.#over(true);
    }
    return told;
  }

  #over(stopped: boolean): void {
    this.#stage = "over";
    this.#second.abort();
    this.#stopping?.tell(stopped);
  }

  /** The server answered with rows, and more follow: a stop that waited for it ends them here. */
  #answered(): void {
    const stopping = this.#stopping;
    if (stopping === undefined) {
      if (this.#stage === "asked") this.#stage = "rows";
      return;
    }
    const failure = new IotdbError(stopping.reason, this.#withStored(TOLD.read[stopping.reason]));
    this.#session?.end(failure, this.#head);
    this.#over(true);
    throw failure;
  }

  /** What a statement that was sent is told with, and that a write keeps what it stored. */
  #withStored(told: string): string {
    return this.options.writes ? `${told} ${STORED}` : told;
  }

  #failed(error: unknown): unknown {
    // A stop before the statement was handed over has told of itself, and nothing the server did not get was a write.
    if (this.#stage !== "asked") {
      this.end();
      return error;
    }
    const stopping = this.#stopping;
    const ended = hasCode(error, CODE.killed, CODE.timedOut);
    this.#over(ended);
    if (!(error instanceof IotdbError)) return error;
    const { kind, message, code } = error;
    const { writes } = this.options;
    if (ended && (code === CODE.timedOut || stopping !== undefined)) {
      const reason = code === CODE.timedOut ? "timeout" : stopping!.reason;
      const told = TOLD[this.#head === undefined ? "killed" : "read"][reason];
      return new IotdbError(reason, this.#withStored(told), code);
    }
    if (!writes || error === this.#unconfirmed) return error;
    if (code === undefined) return unsettled(error);
    return code === CODE.metadata ? new IotdbError(kind, `${message} ${PART_STORED}`, code) : error;
  }

  /** Gives the statement up: its session is closed, and the run is told `sentence` and what may still happen. */
  #giveUp(sentence: string): void {
    if (this.#stage !== "asked") return;
    const seconds = Math.ceil(this.#timeoutMs / 1_000);
    // A write takes no notice of its time everywhere, so no end is promised for one.
    const rest = this.options.writes
      ? MAY_HAVE_RUN
      : `The statement ends by itself after ${seconds.toLocaleString("en-US")} s at the latest.`;
    this.#unconfirmed = new IotdbError("connection", `${sentence} ${rest}`);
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
      const close = (): void => session.end(new IotdbError("cancelled", "The stop is over."));
      signal.addEventListener("abort", close, { once: true });
      if (signal.aborted) close();
      while (this.#stage === "asked") {
        await this.#kill(session);
        await new Promise((resolve) => setTimeout(resolve, LOOKUP_EVERY_MS));
      }
    } catch (error) {
      this.#giveUp(hasCode(error, CODE.mayNot) ? MAY_NOT_END : NOT_CONFIRMED);
    } finally {
      clearTimeout(time);
    }
  }

  /** Looks once for the statement with the run's mark, and asks the server to end it. */
  async #kill(session: Session): Promise<void> {
    const ids: string[] = [];
    await readerOf(session, "ms", LOOKUP_TIMEOUT_MS).each("SHOW QUERIES", (row, places) => {
      const [id, statement] = [
        row[places.get("QueryId") ?? places.get("query_id") ?? -1],
        row[places.get("Statement") ?? places.get("statement") ?? -1],
      ];
      if (typeof id !== "string" || typeof statement !== "string") return;
      if (statement.endsWith(this.options.mark) && QUERY_ID.test(id)) ids.push(id);
    });
    for (const id of ids) {
      try {
        await session.statement(`KILL QUERY '${id}'`, { fetchSize: 1, timeoutMs: LOOKUP_TIMEOUT_MS });
      } catch (error) {
        // The statement ended by itself between the two.
        if (!hasCode(error, CODE.noSuchQuery)) throw error;
      }
    }
  }
}
