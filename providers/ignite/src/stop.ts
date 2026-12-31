/**
 * How far one run of the editor is, and how it is stopped from there.
 *
 * The end of the connection ends a read, and nothing else: a write the server works on goes on without it. So a
 * statement that has no answer yet is ended with KILL QUERY, on the connection that waits for it: the server answers a
 * second request while the first runs, and is the right node for it whatever stands between. What the statement is
 * called there is read from the server's list, which says whose connection each one is of. The statement's own answer
 * decides what is told, never that of the kill.
 *
 * Only a stop of this side comes here. A connection that broke starts nothing.
 */
import { randomBytes } from "node:crypto";
import { AnswerError, ConnectionLostError, IgniteError, unsettled } from "./errors";
import { readerOf } from "./reads";
import type { Session, StatementAnswer } from "./session";

export type StopReason = "cancelled" | "timeout";

const LOOKUP_EVERY_MS = 50;
const STOP_TIMEOUT_MS = 10_000;
/** More than one connection has at once beside the lookup. */
const MAX_LISTED = 100;

const STAY = "Rows it changed stay, and the last of them may be stored a moment later.";
const STAY_BEHIND_FAILURE = "Rows it changed before that stay.";
const GOES_ON = "The server does not stop this statement, and it goes on.";
const NOT_CONFIRMED = "The server did not confirm the stop. The statement may still run or have been carried out.";

/** What a stop is told as, by how the statement ended and why it was stopped. */
const TOLD: Readonly<Record<"unsent" | "read" | "killed", Readonly<Record<StopReason, string>>>> = {
  unsent: {
    cancelled: "The statement was cancelled before it was sent.",
    timeout: "The time of the statement was over before it was sent.",
  },
  read: {
    cancelled: "The statement was cancelled.",
    timeout: "The statement took longer than its time and was stopped.",
  },
  killed: {
    cancelled: `The server ended the statement. ${STAY}`,
    timeout: `The statement took longer than its time, and the server ended it. ${STAY}`,
  },
};

interface Stopping {
  readonly reason: StopReason;
  readonly told: Promise<boolean>;
  readonly tell: (stopped: boolean) => void;
}

export interface StoppableOptions {
  /** Whether the statement is one this package knows as a read, so nothing of it is left once it ended. */
  readonly read: boolean;
  /** Whether it answers rows, and not what it did. */
  readonly answersRows: boolean;
  /** Whether it changes rows one after another, so that a failure in its middle leaves those before it changed. */
  readonly changesRows: boolean;
}

function withStay({ kind, message, code }: AnswerError): AnswerError {
  const ended = /[.!?)]$/.test(message) ? message : `${message}.`;
  return new AnswerError(kind, `${ended} ${STAY_BEHIND_FAILURE}`, code!);
}

export class StoppableRun {
  #stage: "unsent" | "sent" | "rows" | "over" = "unsent";
  #session: Session | undefined;
  #stopping: Stopping | undefined;
  /** What the run is told where a stop gave up on it. */
  #given: IgniteError | undefined;
  readonly #opening = new AbortController();

  constructor(private readonly options: StoppableOptions) {}

  /** Ends the opening of the run's connection. */
  get opening(): AbortSignal {
    return this.#opening.signal;
  }

  /** Sends the statement on `session` and answers what the server did, a stop that came meanwhile among it. */
  async send(session: Session, sql: string, partRows: number): Promise<StatementAnswer> {
    if (this.#stage === "over") throw this.#opening.signal.reason;
    this.#session = session;
    const sent = (): void => {
      if (this.#stage === "unsent") this.#stage = "sent";
    };
    try {
      return this.#answered(await session.statement(sql, { partRows, sent }));
    } catch (error) {
      // A stop gave up meanwhile, so what the connection says of its end is no news.
      throw this.#given ?? this.#failed(error);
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
    if (this.#stage === "sent") void this.#endOnServer(this.#session!);
    else this.#giveUp(TOLD[this.#stage === "unsent" ? "unsent" : "read"][reason], true);
    return told;
  }

  /** Ends the connection with what the run is told, whatever it waits for. */
  #giveUp(sentence: string, stopped: boolean): void {
    if (this.#stage === "over") return;
    const { reason, tell } = this.#stopping!;
    this.#stage = "over";
    this.#given = new IgniteError(stopped ? reason : "connection", sentence);
    this.#opening.abort(this.#given);
    this.#session?.end(this.#given);
    tell(stopped);
  }

  /** Gives up on a statement the server did not end: the end of the connection ends a read, and leaves a write open. */
  #unconfirmed(): void {
    if (this.options.read) this.#giveUp(TOLD.read[this.#stopping!.reason], true);
    else this.#giveUp(NOT_CONFIRMED, false);
  }

  #answered(answer: StatementAnswer): StatementAnswer {
    const stopping = this.#stopping;
    if (stopping === undefined) {
      this.#stage = "rows";
      return answer;
    }
    // A write that has its answer is done, and says so; the rows of a read are not wanted any more.
    if (this.options.answersRows) {
      this.#giveUp(TOLD.read[stopping.reason], true);
      throw this.#given;
    }
    this.#stage = "over";
    stopping.tell(false);
    return answer;
  }

  #failed(error: unknown): unknown {
    const stopping = this.#stopping;
    const { read } = this.options;
    if (stopping !== undefined && error instanceof ConnectionLostError) {
      this.#unconfirmed();
      return this.#given;
    }
    this.#stage = "over";
    if (error instanceof AnswerError) {
      if (error.stopWord !== "killed") {
        stopping?.tell(false);
        return this.options.changesRows && !error.unbegun ? withStay(error) : error;
      }
      stopping?.tell(true);
      if (stopping === undefined)
        return read ? error : new AnswerError(error.kind, `${error.message} ${STAY}`, error.code!);
      return new IgniteError(stopping.reason, TOLD[read ? "read" : "killed"][stopping.reason], error.code);
    }
    stopping?.tell(false);
    return read || !(error instanceof IgniteError) ? error : unsettled(error);
  }

  async #endOnServer(session: Session): Promise<void> {
    const time = setTimeout(() => this.#unconfirmed(), STOP_TIMEOUT_MS);
    // The word is in the lookup alone, so the lookup finds itself by it, and with it whose connection this is.
    const word = randomBytes(16).toString("hex");
    try {
      while (this.#stage === "sent") {
        const id = await this.#find(session, word);
        if (id !== undefined && this.#stage === "sent") await this.#kill(session, id);
        await new Promise((resolve) => setTimeout(resolve, LOOKUP_EVERY_MS));
      }
    } catch {
      // The list could not be read, or the connection broke. The run says so itself where it has its answer.
      this.#unconfirmed();
    } finally {
      clearTimeout(time);
    }
  }

  /**
   * The number of the one statement this connection runs beside the lookup, or undefined where there is none yet. The
   * server compares, so a text of a megabyte is not sent for each look.
   */
  async #find(session: Session, word: string): Promise<string | undefined> {
    const { rows } = await readerOf(session)(
      `SELECT QUERY_ID FROM SYS.SQL_QUERIES WHERE SQL NOT LIKE '%${word}%' AND INITIATOR_ID IN (SELECT INITIATOR_ID FROM SYS.SQL_QUERIES WHERE SQL LIKE '%${word}%')`,
      MAX_LISTED,
    );
    const id = rows[0]?.[0];
    if (rows.length !== 1 || typeof id !== "string") return undefined;
    return id.startsWith(`${session.node}_`) && /^\d{1,19}$/.test(id.slice(session.node.length + 1)) ? id : undefined;
  }

  async #kill(session: Session, id: string): Promise<void> {
    try {
      await session.statement(`KILL QUERY '${id}'`, { partRows: 1 });
    } catch (error) {
      if (!(error instanceof AnswerError)) throw error;
      // Any other refusal is that of a statement which ended between the two, and its own answer is on the way.
      if (error.stopWord === "not-stoppable") this.#giveUp(GOES_ON, false);
    }
  }
}
