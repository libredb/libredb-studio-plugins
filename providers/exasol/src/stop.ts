/**
 * How far one run of the editor is, and how it is stopped from there.
 *
 * A statement the server works on is ended by a request beside it on the same session, which has no answer of its own:
 * what the statement then answers decides what is told. A connection that broke starts nothing, and what is told then
 * says what may have been carried out.
 */
import type { StatementAnswer } from "./answers";
import { ExasolError, withSentence } from "./errors";
import { ENDED } from "./refusals";
import type { Session } from "./session";
import type { Sort } from "./statement";

export type StopReason = "cancelled" | "timeout";

const STOP_TIMEOUT_MS = 10_000;

/** What is told of a statement the server ended, by its sort. */
const TOLD_ENDED: Readonly<Record<Sort, string>> = {
  statement: "The server ended the statement, and nothing of it stays.",
  script: "The server ended the script. What it had committed by then stays.",
  import: "The server ended the import, and nothing of it stays in the database.",
  export: "The server ended the export. A part of the file may be there.",
  // One of several tables commits behind each.
  upkeep:
    "The server ended the statement. The tables it was through with stay as it left them, and no value was changed.",
};

/** What is told of one that was sent and never answered. */
const TOLD_OPEN: Readonly<Record<Sort, string>> = {
  statement: "The statement was carried out whole or not at all: look before you run it again.",
  script: "The script may have been carried out in whole or in part: look before you run it again.",
  import: "The database took all of the import or nothing: look before you run it again.",
  export: "A part of the file may be there: look before you run it again.",
  upkeep: "The statement may have been carried out in whole or in part. It changes no value.",
};

/** What is told behind the server's own word on one that failed. */
const TOLD_FAILED: Readonly<Partial<Record<Sort, string>>> = {
  script: "What the script had committed before stays.",
  export: "A part of the file may be there.",
};

const TIME_OVER = "The time of the statement was over.";
const TOLD_UNSENT: Readonly<Record<StopReason, string>> = {
  cancelled: "The statement was cancelled before it was sent.",
  timeout: `${TIME_OVER} It was not sent.`,
};
const TOLD_READ: Readonly<Record<StopReason, string>> = {
  cancelled: "The statement was cancelled, and its rows are no longer read.",
  timeout: `${TIME_OVER} Its rows are no longer read.`,
};
/** A script answers its rows when it is through, so what it changed is there. */
const SCRIPT_DONE = "The script was carried out, and its rows are no longer read.";
const TOLD_READ_SCRIPT: Readonly<Record<StopReason, string>> = {
  cancelled: SCRIPT_DONE,
  timeout: `${TIME_OVER} ${SCRIPT_DONE}`,
};
/**
 * The server's words on a statement it ended, which stand inside of the failure of the script that ran it. A script may
 * fail with these words of its own, so they count only where a stop was asked for.
 */
const ENDED_IN_SCRIPT = "Client requested execution abort.";
const NOT_CONFIRMED = "The server did not confirm the cancel.";
const ENDED_BY_ANOTHER = "Another session asked for it.";

interface Stopping {
  readonly reason: StopReason;
  readonly told: Promise<boolean>;
  readonly tell: (stopped: boolean) => void;
  /** Ends the wait for an answer that does not come. */
  time?: ReturnType<typeof setTimeout>;
}

export interface StoppableOptions {
  readonly sort: Sort;
  /** Whether what the statement did is kept, so one without an answer may have changed something. */
  readonly writes: boolean;
}

export class StoppableRun {
  #stage: "unsent" | "sent" | "rows" | "over" = "unsent";
  #session: Session | undefined;
  #stopping: Stopping | undefined;
  #readStop: ExasolError | undefined;
  readonly #opening = new AbortController();

  constructor(private readonly options: StoppableOptions) {}

  /** Ends the opening of the run's session. */
  get opening(): AbortSignal {
    return this.#opening.signal;
  }

  /** Why the rows are no longer read, those among them that have come. */
  get readStop(): ExasolError | undefined {
    return this.#readStop;
  }

  /** Sends the statement on `session` and answers what the server did, a stop that came meanwhile among it. */
  async send(session: Session, statement: string, maxRows: number): Promise<StatementAnswer> {
    if (this.#stage === "over") throw this.#opening.signal.reason;
    this.#session = session;
    this.#stage = "sent";
    let answer: StatementAnswer;
    try {
      answer = await session.execute(statement, maxRows);
    } catch (error) {
      throw this.#failed(error);
    }
    return this.#answered(answer);
  }

  /** The run is over: a stop that comes later finds nothing to stop. */
  end(): void {
    this.#stage = "over";
  }

  /** Stops the run and answers whether it was: false for one that finished first or that may have been carried out. */
  stop(reason: StopReason): Promise<boolean> {
    if (this.#stopping !== undefined) return this.#stopping.told;
    if (this.#stage === "over") return Promise.resolve(false);
    const { promise: told, resolve: tell } = Promise.withResolvers<boolean>();
    this.#stopping = { reason, told, tell };
    if (this.#stage === "sent") this.#endOnServer(this.#stopping);
    else {
      if (this.#stage === "unsent") this.#opening.abort(new ExasolError(reason, TOLD_UNSENT[reason]));
      else {
        this.#readStop = new ExasolError(reason, this.#toldRead(reason));
        this.#session?.end(this.#readStop);
      }
      this.#stage = "over";
      tell(true);
    }
    return told;
  }

  #endOnServer(stopping: Stopping): void {
    try {
      this.#session?.abort();
    } catch {
      // The connection has ended, which the statement's own failure tells.
      return;
    }
    stopping.time = setTimeout(() => this.#session?.end(new ExasolError("connection", NOT_CONFIRMED)), STOP_TIMEOUT_MS);
  }

  #answered(answer: StatementAnswer): StatementAnswer {
    const stopping = this.#stopping;
    clearTimeout(stopping?.time);
    this.#stage = "head" in answer && stopping === undefined ? "rows" : "over";
    if (stopping === undefined) return answer;
    if ("changed" in answer) {
      stopping.tell(false);
      return answer;
    }
    stopping.tell(true);
    throw new ExasolError(stopping.reason, this.#toldRead(stopping.reason));
  }

  #toldRead(reason: StopReason): string {
    return (this.options.sort === "script" ? TOLD_READ_SCRIPT : TOLD_READ)[reason];
  }

  #failed(error: unknown): unknown {
    const stopping = this.#stopping;
    clearTimeout(stopping?.time);
    this.#stage = "over";
    if (!(error instanceof ExasolError)) {
      stopping?.tell(false);
      return error;
    }
    const { sort, writes } = this.options;
    const isEndedInScript = stopping !== undefined && sort === "script" && error.message.includes(ENDED_IN_SCRIPT);
    if (error.code === ENDED || isEndedInScript) {
      stopping?.tell(true);
      const told = [
        ...(stopping?.reason === "timeout" ? [TIME_OVER] : []),
        TOLD_ENDED[sort],
        ...(stopping === undefined ? [ENDED_BY_ANOTHER] : []),
      ];
      return new ExasolError(stopping?.reason ?? "cancelled", told.join(" "), error.code);
    }
    stopping?.tell(false);
    if (!writes) return error;
    // A connection that ended leaves open what was done; any other failure is the server's word on the statement.
    const sentence = error.kind === "connection" ? TOLD_OPEN[sort] : TOLD_FAILED[sort];
    return sentence === undefined ? error : withSentence(error, sentence);
  }
}
