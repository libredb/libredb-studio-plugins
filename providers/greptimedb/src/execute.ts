/**
 * One run of the editor's text: held to the gate, sent once, and read as Studio asks for its rows. The page goes beside
 * the text as a parameter, which bounds the rows of an answer and leaves alone what a write changes.
 */
import {
  type CallContext,
  type ExecuteAnswer,
  type ExecuteRequest,
  type PageBound,
  readerSource,
  type ResultSource,
  rowsSource,
} from "@libredb/provider-sdk/calls";
import type { Client } from "./client";
import { asSentence, GreptimedbError, toThrown } from "./errors";
import { refuseWrite, whyNoRead } from "./read-only";
import { refusalOf } from "./refusals";
import { AnswerRows } from "./rows";
import type { Runs } from "./runs";
import { type Sent, sentOf } from "./sent";
import { createStop, type Stop } from "./stop";
import { columnsOf } from "./values";

export interface RunSession {
  readonly client: Client;
  readonly runs: Runs;
  readonly readOnly: boolean;
  readonly secretForms: readonly string[];
  readonly statementTimeoutMs: number | undefined;
}

const NO_OFFSET =
  "A result is read from its first row alone. Write LIMIT and OFFSET into the statement. Nothing was sent.";

/** The time kept at the end of a call, so a statement that is out of time is still ended inside it. */
const KEPT_MS = 1_000;
/** What is kept of a call that has little time: the last quarter. */
const KEPT_SHARE = 0.25;

const NEVER_SENT = {
  cancelled: "The statement was cancelled before it was sent. Nothing was run.",
  timeout: "The statement's time ended before it was sent. Nothing was run.",
} as const;
const CLOSED = {
  cancelled: "The statement was cancelled.",
  timeout: "The statement took longer than its time, so it was ended.",
} as const;
/** Said of a read that is stopped before its first rows came, while the server may still be computing them. */
const GOES_ON = "The connection to the server was closed, and the server may go on computing it for some time.";
const READ_CLOSED = {
  cancelled: `The statement was cancelled. ${GOES_ON}`,
  timeout: `The statement took longer than its time. ${GOES_ON}`,
} as const;
const WRITE_CLOSED =
  "The connection to the server was closed. An INSERT or DELETE ends there and keeps the rows it changed by then; a CREATE, ALTER or DROP is carried out. Look at the data before you run it again.";
const MAY_HAVE_RUN = "The statement may have been carried out. Look at the data before you run it again.";
const NO_PLAN = "The server has no plan for this statement.";
const CARRIED_OUT = "The statement was carried out.";
const HOLDS_ONCE =
  "This holds for its own request alone: the next statement starts with the connection's settings again.";
const USED_ONCE = `${HOLDS_ONCE} Name the database in front of the table instead.`;

/** The code of a failure without a reason, which is also the answer to EXPLAIN in front of what has no plan. */
const NO_REASON_CODE = 1003;
/** The statements whose answer counts rows. */
const COUNTED = new Set(["INSERT", "REPLACE", "DELETE", "COPY"]);

/** How long a statement may take: its own bound, or the call's time without what a stop needs of it. */
function timeOf(ctx: CallContext, bound = Number.POSITIVE_INFINITY): number {
  const left = ctx.deadline - Date.now();
  return Math.min(bound, left - Math.min(KEPT_MS, left * KEPT_SHARE), 2 ** 31 - 1);
}

/** One statement on its way, and what its failures mean. */
class Run {
  /** Whether the statement is known to change nothing, so that nothing of it is left behind a stop. */
  private readonly isRead: boolean;
  /** Whether the stop is known to have ended the statement. */
  wasStopped = false;

  constructor(
    private readonly session: RunSession,
    private readonly stop: Stop,
    private readonly sent: Sent,
    private readonly isPlan: boolean,
  ) {
    refuseWrite(session.readOnly, sent.pieces);
    this.isRead = session.readOnly || whyNoRead(sent.pieces) === undefined;
  }

  /** Sends the statement, and answers its rows once the first ones came. */
  async start(page: PageBound): Promise<AnswerRows> {
    const { client, secretForms } = this.session;
    const answer = await client.sendForParts(
      { sql: this.sent.sql, ...("limit" in page ? { limit: page.limit } : {}) },
      this.stop.signal,
    );
    try {
      const rows = new AnswerRows({
        answer,
        failure: (body) => refusalOf({ status: answer.status, body }, secretForms),
      });
      await rows.begin(() => this.stop.reading());
      return rows;
    } catch (error) {
      answer.close();
      throw error;
    }
  }

  /** A failure as the user is told it, by how far the statement had come and why it was stopped. */
  told(error: unknown): unknown {
    const failure = this.session.client.worded(error);
    if (!(failure instanceof GreptimedbError)) return failure;
    const { reason, isReading } = this.stop;
    const { kind, message, facts } = failure;
    const isHarmless = isReading || this.isRead;
    if (reason !== undefined && kind === "cancelled") {
      this.wasStopped = facts.neverSent === true || isReading;
      if (facts.neverSent === true) return new GreptimedbError(reason, NEVER_SENT[reason]);
      if (isReading) return new GreptimedbError(reason, CLOSED[reason]);
      if (this.isRead) return new GreptimedbError(reason, READ_CLOSED[reason]);
      return new GreptimedbError(reason === "timeout" ? reason : "connection", WRITE_CLOSED);
    }
    if (this.isPlan && facts.code === NO_REASON_CODE) return new GreptimedbError("query", NO_PLAN);
    if (facts.unsettled === true && !isHarmless) {
      return new GreptimedbError(kind, `${asSentence(message)} ${MAY_HAVE_RUN}`);
    }
    return new GreptimedbError(kind, message, facts, this.sent.positionOf(facts.place));
  }
}

/** The rows as Studio pulls them; `ended` is told once they are over. */
function sourceOf(rows: AnswerRows, page: PageBound, run: Run, ended: () => void): ResultSource {
  const columns = columnsOf(rows.columns ?? []);
  const close = (): void => {
    rows.close();
    ended();
  };
  /** The number of the statement's rows, where these are all of them: behind a full page may be more. */
  const count = (): number | undefined => {
    const { rowCount } = rows;
    return rowCount !== undefined && "limit" in page && rowCount >= page.limit ? undefined : rowCount;
  };
  // One of them whose documents stay text is said of at the end.
  if (rows.rowCount !== undefined && rows.textPlaces.size === 0) {
    const source = rowsSource(columns, rows.take(), count());
    close();
    return source;
  }
  return readerSource(columns, {
    // Asked for with each part, since a later one may hold the first of them.
    get textPlaces() {
      return rows.textPlaces;
    },
    async read() {
      try {
        return await rows.next();
      } catch (error) {
        const failure = run.told(error);
        close();
        throw toThrown(failure);
      }
    },
    async close() {
      close();
      const rowCount = count();
      return rowCount === undefined ? {} : { rowCount };
    },
  });
}

/** What a statement without rows came to. */
function doneOf(affected: number | undefined, word: string): Pick<ExecuteAnswer, "results" | "warnings"> {
  if (COUNTED.has(word)) return { results: [rowsSource([], [], affected)], warnings: [] };
  return { results: [rowsSource([], [])], warnings: [{ message: CARRIED_OUT }] };
}

export async function runStatement(
  session: RunSession,
  { statement, page, plan, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  if ("offset" in page && page.offset !== 0) throw new GreptimedbError("offset-unsupported", NO_OFFSET);
  const sent = sentOf(statement, plan === true);
  const stop = createStop();
  const run = new Run(session, stop, sent, plan === true);
  const letGo = session.runs.start(runId, stop);
  const timer = setTimeout(() => void stop.stop("timeout"), Math.max(0, timeOf(ctx, session.statementTimeoutMs)));
  const cancel = (): void => void stop.stop(Date.now() >= ctx.deadline ? "timeout" : "cancelled");
  const ended = (): void => {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", cancel);
    letGo();
    stop.over(run.wasStopped);
  };
  ctx.signal.addEventListener("abort", cancel, { once: true });
  if (ctx.signal.aborted) cancel();
  try {
    const rows = await run.start(page);
    const isOnce = sent.word === "USE" || sent.word === "SET";
    const once = isOnce ? [{ message: sent.word === "USE" ? USED_ONCE : HOLDS_ONCE }] : [];
    if (rows.columns === undefined) {
      rows.close();
      ended();
      const done = doneOf(rows.affected, sent.word);
      return { ...done, warnings: isOnce ? once : done.warnings, pageApplied: false };
    }
    return { results: [sourceOf(rows, page, run, ended)], warnings: once, pageApplied: "limit" in page };
  } catch (error) {
    const failure = run.told(error);
    ended();
    throw failure;
  }
}
