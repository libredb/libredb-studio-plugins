/**
 * One run of the editor's text: held to the gate, sent with its mark behind it, and read whole. A page is the most
 * rows the server answers with those before the page passed over, so every statement pages and none is rewritten.
 *
 * A read whose answer leaves a value open is sent a second time as text (second.ts), and then only the second answer
 * is shown. Both are one run, with one time and one stop.
 */
import {
  type CallContext,
  type ExecuteAnswer,
  type ExecuteRequest,
  type PageBound,
  rowsSource,
} from "@libredb/provider-sdk/calls";
import type { HeadColumn, ResultSet } from "./answer";
import type { Client, RequestBounds } from "./client";
import { asSentence, IrisError, isRefusal, refusedBeforeSend } from "./errors";
import type { Mark, Marks } from "./marks";
import { planLines, planOf } from "./plan";
import { refuseWrite, whyNoRead } from "./read-only";
import type { Runs } from "./runs";
import { columnsRead, secondRead, type Wrappable, wrappable } from "./second";
import { readStatement, type Statement, takesMark, withMark } from "./statement";
import { createStop, stillRuns, type Stop } from "./stop";
import { columnsOf, cutNotice, firstValues, openColumns, openNotices, secondValues } from "./values";

export interface RunSession {
  readonly client: Client;
  readonly runs: Runs;
  readonly marks: Marks;
  readonly readOnly: boolean;
  readonly statementTimeoutMs: number | undefined;
}

/** The most rows from the first of the statement to the last of a page. */
const MAX_ROWS = 100_000;
const MAX_ANSWER_MIB = 32;
const MAX_RUN_MS = 300_000;
/** The time kept at the end of a call, so a statement that is out of time is still ended inside it. */
const KEPT_MS = 6_000;
/** What is kept of a call that has little time: the last quarter. */
const KEPT_SHARE = 0.25;

const TOO_FAR =
  "The page ends behind row 100,000, the last this package reads of a statement. Narrow the statement with a condition. Nothing was sent.";
const NO_PAGE =
  "A later page runs the statement again, and this one is not known to be a read. Run it by itself. Nothing was sent.";
const DONE = "Done. The server names no row count.";
const NEVER_SENT = {
  cancelled: "The statement was cancelled before it was sent. Nothing was run.",
  timeout: "The statement's time ended before it was sent. Nothing was run.",
} as const;
/** What a read is told that was ended behind its first answer, before it was asked for a second time. */
const BETWEEN = {
  cancelled: "The statement was cancelled before its answer was complete.",
  timeout: "The statement took longer than its time.",
} as const;
const TIME_OVER = "The statement took longer than its time. ";
const ENDED = "The server ended the statement";
const LOOK = "Look at the data before you run it again.";
/** The server takes the changes of such a statement back, unless the end of the statement was as near as its stop. */
const TAKEN_BACK = ` and takes its changes back, as a rule. ${LOOK}`;
const MAY_STAY = `, and what it had changed until then may stay. ${LOOK}`;
const STOPPED_WAITING = "Studio stopped waiting. The server may still be working on this statement";
const CARRIED_OUT = `, and it may have been carried out. ${LOOK}`;
const MAY_HAVE_RUN = `The statement may have been carried out. ${LOOK}`;
/** Stands in the words of an error that may be one of the moment, so the same read may be answered. */
const PASSING = "<INVALID OREF>";
const RUN_AGAIN = "This read may be answered when you run it again.";
const STILL_RUNS = "The statement is still running on the server.";
const RUNS_NO_MORE = "The statement was not found running on the server any more.";

/** The statements whose changes the server takes back when it ends them, unless they say %NOJOURN. */
const TAKES_BACK: ReadonlySet<string> = new Set(["INSERT", "UPDATE", "DELETE"]);

const takesBack = ({ verb, tokens }: Statement): boolean =>
  TAKES_BACK.has(verb) && !tokens.some(({ kind, text }) => kind === "word" && text === "%NOJOURN");

/** How long a statement may take: its own bound, or the call's time without what a stop needs of it. */
function timeOf(ctx: CallContext, bound = MAX_RUN_MS): number {
  const left = ctx.deadline - Date.now();
  return Math.min(bound, MAX_RUN_MS, left - Math.min(KEPT_MS, left * KEPT_SHARE));
}

interface Page {
  readonly offset: number;
  readonly limit: number;
}

function pageOf(page: PageBound, isRead: boolean): Page {
  if ("unlimited" in page) return { offset: 0, limit: MAX_ROWS };
  if (page.offset + page.limit > MAX_ROWS) throw refusedBeforeSend(TOO_FAR);
  if (page.offset > 0 && !isRead) throw refusedBeforeSend(NO_PAGE);
  return page;
}

/** What one run shows. */
interface Shown {
  readonly columns: readonly HeadColumn[];
  readonly values: readonly (readonly unknown[])[];
  /** Whether the statement has rows behind these. */
  readonly more: boolean;
  readonly notices: readonly string[];
}

/** One statement on its way: what is sent of it, and what its failures mean. */
class Run {
  private mark: Mark | undefined;
  private answered = false;

  constructor(
    private readonly session: RunSession,
    private readonly stop: Stop,
    private readonly statement: Statement,
    private readonly plan: boolean,
    private readonly isRead: boolean,
    private readonly page: Page,
    private readonly ends: number,
  ) {}

  private async send(sql: string): Promise<readonly ResultSet[]> {
    const { client, marks } = this.session;
    const { reason } = this.stop;
    if (reason !== undefined) throw new IrisError(reason, NEVER_SENT[reason], { neverSent: true });
    if (!this.plan && takesMark(this.statement)) this.mark ??= await marks.take(this.stop.unsent);
    this.stop.sending(this.mark?.text);
    const bounds: RequestBounds = {
      signal: this.stop.cut,
      signalUntilSent: this.stop.unsent,
      // The run's own time ends it by a stop, which waits for the answer; this is behind both.
      timeoutMs: this.ends - performance.now() + KEPT_MS,
      maxMiB: MAX_ANSWER_MIB,
    };
    const max = this.page.offset + this.page.limit + 1;
    const text = this.mark === undefined ? sql : withMark(sql, this.mark.text);
    const sets = await client.query({ sql: text, max }, bounds);
    this.answered = true;
    return sets;
  }

  /** The page's part of `set`. */
  private paged({ columns, rows }: ResultSet): { readonly set: ResultSet; readonly more: boolean } {
    const end = this.page.offset + this.page.limit;
    return { set: { columns, rows: rows.slice(this.page.offset, end) }, more: rows.length > end };
  }

  /** The same read as text, or undefined where the server takes it in no such form. */
  private async again(parts: Wrappable, columns: readonly HeadColumn[], unwritten = false): Promise<Shown | undefined> {
    try {
      const [answer] = await this.send(secondRead(parts, columns, unwritten));
      if (answer?.columns.length !== columns.length) return undefined;
      const { set, more } = this.paged(answer);
      const notice = cutNotice(columns, set.rows);
      return { columns, values: secondValues(set.rows, columns), more, notices: notice === undefined ? [] : [notice] };
    } catch (error) {
      if (isRefusal(error) && error.facts.interrupted !== true) return undefined;
      throw error;
    }
  }

  /** What a read is shown as whose own answer the API could not write. */
  private async unwritten(failure: unknown): Promise<Shown> {
    const parts = this.isRead ? wrappable(this.statement) : undefined;
    if (!(failure instanceof IrisError) || failure.facts.unwritable !== true || parts === undefined) throw failure;
    let columns: readonly HeadColumn[] | undefined;
    try {
      columns = (await this.send(columnsRead(parts)))[0]?.columns;
    } catch (error) {
      if (!isRefusal(error) || error.facts.interrupted === true) throw error;
    }
    const shown = columns === undefined ? undefined : await this.again(parts, columns, true);
    if (shown === undefined) throw failure;
    return shown;
  }

  /** Runs the statement; answers what it shows, or undefined for one without a result. */
  async start(): Promise<Shown | undefined> {
    let sets: readonly ResultSet[];
    try {
      sets = await this.send(this.plan ? planOf(this.statement) : this.statement.text);
    } catch (error) {
      if (this.plan) throw error;
      return this.unwritten(error);
    }
    const [first, ...others] = sets;
    if (first === undefined) return undefined;
    const { set, more } = this.paged(first);
    if (this.plan) return { columns: set.columns, values: planLines(firstValues(set)), more, notices: [] };
    const open = openColumns(set);
    if (open.length > 0 && this.isRead) {
      const parts = wrappable(this.statement);
      const shown = parts === undefined ? undefined : await this.again(parts, set.columns);
      if (shown !== undefined) return shown;
    }
    const notices = [...openNotices(set, open)];
    if (others.length > 0) {
      notices.push(
        `The statement answered ${others.length + 1} result sets, and the first is shown. Run what makes each by itself to see the others.`,
      );
    }
    return { columns: set.columns, values: firstValues(set), more, notices };
  }

  /** A failure as the user is told it, by how the run was stopped and what may have become of the statement. */
  async told(failure: unknown): Promise<unknown> {
    if (!(failure instanceof IrisError)) return failure;
    const { reason } = this.stop;
    const { kind, message, facts } = failure;
    const over = reason === "timeout" ? TIME_OVER : "";
    if (reason !== undefined && facts.neverSent === true) {
      return new IrisError(reason, (this.answered ? BETWEEN : NEVER_SENT)[reason], facts);
    }
    if (facts.interrupted === true) {
      const takenBack = takesBack(this.statement) && facts.answering !== true;
      const changes = this.isRead ? "." : takenBack ? TAKEN_BACK : MAY_STAY;
      return new IrisError(reason ?? "cancelled", `${over}${ENDED}${changes}`, facts);
    }
    if (reason !== undefined && kind === "cancelled") {
      return new IrisError(reason, `${over}${STOPPED_WAITING}${this.isRead ? "." : CARRIED_OUT}`, facts);
    }
    if (facts.unsettled !== true && facts.answering !== true) {
      return this.isRead && message.includes(PASSING) ? new IrisError(kind, `${message} ${RUN_AGAIN}`, facts) : failure;
    }
    const words = [asSentence(message)];
    if (facts.waitedOut === true && this.mark !== undefined) {
      const runs = await stillRuns(this.session.client, this.mark.text);
      if (runs !== undefined) words.push(runs ? STILL_RUNS : RUNS_NO_MORE);
    }
    if (!this.isRead) words.push(MAY_HAVE_RUN);
    return new IrisError(kind, words.join(" "), facts);
  }

  /** Hands the mark back once the run has ended with `failure`, or with none. */
  release(failure?: unknown): void {
    this.mark?.release(failure instanceof IrisError && failure.facts.unsettled === true);
  }
}

/** Whether a run that ended with `failure` was ended by its stop, before it was sent or on the server. */
const wasEnded = (failure: unknown): boolean =>
  failure instanceof IrisError && (failure.facts.neverSent === true || failure.facts.interrupted === true);

function answerOf(shown: Shown | undefined, page: Page, { page: asked, plan }: ExecuteRequest, isRead: boolean) {
  if (shown === undefined) {
    return { results: [rowsSource([], [])], warnings: [{ message: DONE }], pageApplied: false };
  }
  const { columns, values, more, notices } = shown;
  const whole = page.offset === 0 && !more;
  const isUnlimited = "unlimited" in asked;
  const applied = !isUnlimited && isRead && plan !== true;
  return {
    results: [rowsSource(columnsOf(columns), values, whole ? values.length : undefined)],
    warnings: notices.map((message) => ({ message })),
    pageApplied: applied,
    ...(more && !applied ? { boundApplied: true as const } : {}),
  };
}

export async function runStatement(
  session: RunSession,
  request: ExecuteRequest,
  ctx: CallContext,
): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const statement = readStatement(request.statement);
  refuseWrite(statement, session);
  const plan = request.plan === true;
  if (plan) planOf(statement);
  const isRead = whyNoRead(statement) === undefined;
  const page = pageOf(request.page, isRead);
  const stop = createStop(session.client);
  const letGo = session.runs.start(request.runId, stop);
  const time = timeOf(ctx, session.statementTimeoutMs);
  const run = new Run(session, stop, statement, plan, isRead, page, performance.now() + time);
  const timer = setTimeout(() => void stop.stop("timeout"), Math.max(0, time));
  const cancel = (): void => void stop.stop(Date.now() >= ctx.deadline ? "timeout" : "cancelled");
  const ended = (failure?: unknown): void => {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", cancel);
    letGo();
    run.release(failure);
    stop.over(wasEnded(failure));
  };
  ctx.signal.addEventListener("abort", cancel, { once: true });
  if (ctx.signal.aborted) cancel();
  try {
    const shown = await run.start();
    ended();
    return answerOf(shown, page, request, isRead);
  } catch (error) {
    const failure = await run.told(error);
    ended(failure);
    throw failure;
  }
}
