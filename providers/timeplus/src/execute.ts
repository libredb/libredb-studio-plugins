/**
 * One run of the editor's text: held to the gate, sent once as it was typed, and read as Studio asks for its rows. A
 * page is cut from the rows as they come, and the statement is ended behind it: the server applies a page it is told of
 * to parts of the statement as well.
 */
import { randomUUID } from "node:crypto";
import {
  type CallContext,
  type ExecuteAnswer,
  type ExecuteRequest,
  type PageBound,
  readerSource,
  type ResultSource,
  rowsSource,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { type Client, type ProtonRequest, secondsFor, type Send, type SettingsLevel } from "./client";
import { asSentence, refusedBeforeSend, TimeplusError, toThrown } from "./errors";
import { ASKING_MS, liveNotice, readFirst, WINDOW_MS } from "./live";
import { readsStreamFunctions, refuseWrite } from "./read-only";
import { errorOf, failureOf, overTime, quotedText, type RefusalContext } from "./refusals";
import { AnswerRows } from "./rows";
import type { Runs } from "./runs";
import {
  asksForNewRows,
  holdsAnother,
  holdsEmit,
  readStatement,
  type Statement,
  type StatementKind,
} from "./statement";
import { createStop, type Stop } from "./stop";
import { columnsOf } from "./values";

export interface RunSession {
  readonly client: Client;
  readonly runs: Runs;
  readonly readOnly: boolean;
  readonly level: SettingsLevel;
  readonly secretForms: readonly string[];
  readonly statementTimeoutMs: number | undefined;
}

const MAX_TEXT_MIB = 1;
const TEXT_TOO_LARGE = `The text is larger than ${MAX_TEXT_MIB} MiB, the most one run takes. Nothing was sent.`;
const NO_STATEMENT = "The text holds no statement. Nothing was sent.";
const ONE_ONLY = "Timeplus Proton takes one statement in a request. Run them one by one. Nothing was sent.";
const HALF_CHARACTER = "The text holds half of a character, which cannot be sent as it is. Nothing was sent.";
const ENDLESS_INSERT =
  "This INSERT reads rows as they come, so it never ends, and this server cannot stop an INSERT. A materialized view does this: CREATE MATERIALIZED VIEW <name> INTO <stream> AS SELECT ... Nothing was sent.";
const ENDLESS_SUBSCRIBE = "SUBSCRIBE never ends, and Studio cannot show its rows. Nothing was sent.";

/** The time kept at the end of a call, so a statement that is out of time is still ended inside it. */
const KEPT_MS = 3_000;
/** What is kept of a call that has little time: the last quarter. */
const KEPT_SHARE = 0.25;
/** How much later than the server's own end of a statement the package ends it, so that the server's words are heard. */
const LATER_MS = 500;
/** The same for an INSERT, which nothing but the server's own end can end. */
const INSERT_LATER_MS = 1_500;

const NEVER_SENT = {
  cancelled: "The statement was cancelled before it was sent. Nothing was run.",
  timeout: "The statement's time ended before it was sent. Nothing was run.",
} as const;
const STOPPED = "The statement was cancelled.";
const UNCONFIRMED =
  "The server did not confirm the stop, so the statement may still run there. Look for it under Sessions.";
const INSERT_GOES_ON =
  "This server cannot stop an INSERT. It goes on until it is done or its time limit ends, and what it stores stays.";
const ASKED_TO_END =
  "The server was asked to end this statement, and may have carried it out all the same. Look at the data before you run it again.";
const TIME_ENDED = "The statement's time ended.";
const STILL_READ =
  "The page is whole. The server did not confirm the end of the statement behind it, so it may still run there: look for it under Sessions.";
const MAY_HAVE_RUN = "The statement may have been carried out. Look at the data before you run it again.";
const ROWS_TAKEN = "The rows were taken. Proton states no number, and they show in a read about two seconds later.";
const CARRIED_OUT = "The statement was carried out.";
const EMIT_IGNORED =
  "EMIT works only on a read of new rows. This answer is over the rows that are stored. Add SETTINGS query_mode='streaming' to wait for new ones.";
const MAX_TOTALS = 500;
const MAX_NAMES = 300;

/** What a result says of the cells that are shown as text for a key they hold twice. */
const twiceKeyed = ({ twiceKeyed: names }: AnswerRows): readonly string[] =>
  names.length === 0
    ? []
    : [
        `A map that holds a key twice is shown as the server wrote it, here in ${names.join(", ").slice(0, MAX_NAMES)}.`,
      ];

/** How long a statement may take, and how much longer the package waits for the server to end it. */
function timesOf(ctx: CallContext, bound: number | undefined, kind: StatementKind) {
  const left = ctx.deadline - Date.now();
  const kept = Math.min(KEPT_MS, left * KEPT_SHARE);
  const time = Math.min(bound ?? Number.POSITIVE_INFINITY, left - kept, 2 ** 31 - 1 - KEPT_MS);
  return { time, later: Math.min(kept / 2, kind === "insert" ? INSERT_LATER_MS : LATER_MS) };
}

/** Whether a run that ended with `failure` was ended by its stop. */
const wasStopped = (failure: unknown): boolean =>
  failure instanceof TimeplusError && (failure.kind === "cancelled" || failure.kind === "timeout");

/** One statement on its way: what it was sent as, and what its failures mean. */
class Run {
  readonly request: ProtonRequest;
  readonly context: RefusalContext & Required<Pick<RefusalContext, "run">>;

  constructor(
    private readonly session: RunSession,
    readonly stop: Stop,
    readonly statement: Statement,
    readonly kind: StatementKind,
    private readonly front: string,
    { queryId, timeMs }: { queryId: string; timeMs: number },
  ) {
    this.request = {
      sql: `${front}${statement.text}`,
      queryId,
      readsStreamFunctions: session.readOnly && readsStreamFunctions(statement),
    };
    this.context = {
      secretForms: session.secretForms,
      signedIn: true,
      run: { kind, seconds: secondsFor(timeMs), mayChange: session.level === 0 },
    };
  }

  /** Sends the statement; its rows are the answer's once it comes. */
  send(timeoutMs: number, page: { readonly limit: number; readonly offset: number } | undefined): AnswerRows {
    const { client } = this.session;
    const { unsent: signalUntilSent, cut: signal } = this.stop;
    this.stop.sending();
    const bounds = { signal, signalUntilSent, timeoutMs, run: this.context.run };
    const answer = client.sendForParts(this.request, bounds).then(
      (head) => {
        this.stop.reading();
        return head;
      },
      (error: unknown) => {
        this.stop.over(wasStopped(error), error instanceof TimeplusError && error.facts.neverSent === true);
        throw error;
      },
    );
    return new AnswerRows({
      answer,
      // Of a page of no rows only the columns are read.
      skip: page?.limit === 0 ? 0 : page?.offset,
      most: page === undefined ? undefined : Math.max(page.limit, 1),
      failure: (words) => failureOf(errorOf(words) ?? { code: 0, words }, this.context),
    });
  }

  /** How the server is asked about a read of this run, or undefined where it runs none that waits for new rows. */
  get asking(): Send | undefined {
    const { client, level, readOnly } = this.session;
    const { readsStreamFunctions: mayAsk } = this.request;
    if (level === 1 || (level === 0 && readOnly && mayAsk !== true)) return undefined;
    let until: number | undefined;
    return (request) => {
      until ??= performance.now() + ASKING_MS;
      return client.sendAside(
        { ...request, readsStreamFunctions: mayAsk === true },
        { signal: this.stop.unsent, timeoutMs: until - performance.now() },
      );
    };
  }

  /** A failure as the user is told it, by how far the statement had come and why it was stopped. */
  async told(error: unknown): Promise<unknown> {
    const failure = this.session.client.worded(error, 0);
    if (!(failure instanceof TimeplusError)) return failure;
    await this.stop.settled();
    const { reason, unconfirmed, phase } = this.stop;
    const { kind, message, facts } = failure;
    if ((reason === "cancelled" || reason === "timeout") && kind === "cancelled") {
      if (facts.neverSent === true || phase === "asking") return new TimeplusError(reason, NEVER_SENT[reason]);
      if (unconfirmed) return new TimeplusError("connection", this.kind === "insert" ? INSERT_GOES_ON : UNCONFIRMED);
      if (this.kind === "other") {
        return reason === "timeout"
          ? new TimeplusError(reason, `${TIME_ENDED} ${ASKED_TO_END}`)
          : new TimeplusError("connection", ASKED_TO_END);
      }
      return new TimeplusError(reason, reason === "cancelled" ? STOPPED : overTime("", this.context.run));
    }
    // The server says that it stopped a statement whose work it has done.
    const isOpen = facts.unsettled === true || (this.kind === "other" && (kind === "cancelled" || kind === "timeout"));
    const wasSent = phase !== "asking" && facts.neverSent !== true;
    const mayHaveRun = isOpen && wasSent && this.kind !== "read" && this.kind !== "show";
    return mayHaveRun ? new TimeplusError(kind, `${asSentence(message)} ${MAY_HAVE_RUN}`) : this.placed(failure);
  }

  /** `failure` with its place in the user's text, where it is in there. */
  private placed(failure: TimeplusError): TimeplusError {
    const { at } = failure.facts;
    const sent = Buffer.from(this.request.sql, "utf8");
    if (at === undefined || at > sent.length + 1) return failure;
    const before = sent.subarray(0, at - 1);
    const position = before.toString("utf8").length + 1 - this.front.length;
    if (position < 1 || position > this.statement.text.length + 1) return failure;
    return new TimeplusError(failure.kind, failure.message, failure.facts, position);
  }
}

function checkedStatement(text: string): Statement {
  if (text.trim() === "") throw refusedBeforeSend(NO_STATEMENT);
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_MIB * 1_048_576) throw refusedBeforeSend(TEXT_TOO_LARGE);
  if (!text.isWellFormed()) throw refusedBeforeSend(HALF_CHARACTER);
  const statement = readStatement(text);
  if (statement.tokens.length === 0) throw refusedBeforeSend(NO_STATEMENT);
  if (holdsAnother(statement.tokens)) throw refusedBeforeSend(ONE_ONLY);
  return statement;
}

/** Refuses what would read new rows for as long as the server runs, and what nothing could end then. */
function refuseEndless({ kind, word, tokens }: Statement): void {
  if (!asksForNewRows(tokens)) return;
  if (kind === "insert") throw refusedBeforeSend(ENDLESS_INSERT);
  if (word === "SUBSCRIBE") throw refusedBeforeSend(ENDLESS_SUBSCRIBE);
}

/** The rows as Studio pulls them; `ended` is told the failure that ended them, or nothing. */
function sourceOf(rows: AnswerRows, page: PageBound, run: Run, ended: (failure?: unknown) => void): ResultSource {
  const columns = columnsOf(rows.columns ?? []);
  const isEmptyPage = "limit" in page && page.limit === 0;
  /** The number of the statement's rows, where these are all of them: before a later page and behind a full one are more. */
  const count = (): { readonly rowCount?: number } => {
    if (!rows.ended || rows.cut || isEmptyPage) return {};
    if ("limit" in page && (page.offset > 0 || rows.count >= page.limit)) return {};
    return { rowCount: rows.count };
  };
  const close = async (): Promise<void> => {
    if (!rows.ended || rows.cut) await run.stop.stop("enough");
    rows.close();
    ended();
  };
  // One of them whose lists stay text is said of at the end, and so is a stop that nobody confirmed.
  if (rows.ended && !rows.cut && rows.textPlaces.size === 0) {
    const source = rowsSource(columns, isEmptyPage ? [] : rows.take(), count().rowCount);
    void close();
    return source;
  }
  const said = twiceKeyed(rows);
  let first = isEmptyPage;
  return readerSource(columns, {
    get textPlaces() {
      return rows.textPlaces;
    },
    async read() {
      if (first) return { rows: [], done: true };
      first = false;
      try {
        return await rows.next();
      } catch (error) {
        const failure = await run.told(error);
        rows.close();
        ended(failure);
        throw toThrown(failure);
      }
    },
    async close() {
      await close();
      // The first answer has said it of the rows that were there by then.
      const warnings = twiceKeyed(rows).filter((message) => !said.includes(message));
      if (rows.cut && run.stop.unconfirmed) warnings.push(STILL_READ);
      return { ...count(), ...(warnings.length === 0 ? {} : { warnings: warnings.map((message) => ({ message })) }) };
    },
  });
}

/** What a read says beside its rows, and the source of these. */
async function readRows(
  { rows, run, page, queryId, send, began, ends }: Parameters<typeof readFirst>[0] & { run: Run; page: PageBound },
  ended: (failure?: unknown) => void,
): Promise<{ readonly source: ResultSource; readonly notices: readonly string[] }> {
  const { statement, stop } = run;
  const first = await readFirst({ rows, statement, queryId, send, began, ends });
  const asks = asksForNewRows(statement.tokens);
  const notices = holdsEmit(statement.tokens) && !asks ? [EMIT_IGNORED] : [];
  if (rows.empty) throw new TimeplusError("connection", "The server answered this read without a word.");
  if (!first.live) {
    const isFull = "limit" in page && page.limit > 0 && rows.count >= page.limit;
    if (first.ended && asks && isFull) {
      notices.push(liveNotice({ count: rows.count, came: "ended", stopped: true }, 0));
    }
    if (rows.columns === undefined) await rows.begin();
    if (rows.totals !== undefined) {
      const totals = quotedText(JSON.stringify(rows.totals), run.context.secretForms).slice(0, MAX_TOTALS);
      notices.push(`The totals row is not among the rows: ${totals}`);
    }
    return { source: sourceOf(rows, page, run, ended), notices: [...notices, ...twiceKeyed(rows)] };
  }
  const { came, failure } = first;
  if (failure !== undefined && (stop.reason !== undefined || rows.count === 0)) throw failure;
  if (came !== "ended" || rows.cut) {
    await stop.stop("enough");
    rows.takeLast();
  }
  // A stop of the user's that came first is the end of the run.
  if (stop.reason === "cancelled" || stop.reason === "timeout") throw new TimeplusError("cancelled", STOPPED);
  if (failure !== undefined) {
    const told = await run.told(failure);
    notices.push(told instanceof Error ? told.message : String(told));
  } else if (came !== "ended" || rows.count > 0) {
    const seconds = Math.max(1, Math.round((performance.now() - began) / 1_000));
    notices.push(
      liveNotice({ count: rows.count, came, stopped: !stop.unconfirmed }, Math.min(seconds, WINDOW_MS / 1_000)),
    );
  }
  const columns = columnsOf(rows.columns ?? []);
  const large = columns.filter((_, at) => rows.textPlaces.has(at)).map(({ name }) => name);
  notices.push(...twiceKeyed(rows), ...(large.length === 0 ? [] : [staysTextWarning(large).message]));
  const source = rowsSource(columns, "limit" in page && page.limit === 0 ? [] : rows.take());
  rows.close();
  ended();
  return { source, notices };
}

export async function runStatement(
  session: RunSession,
  { statement: text, page, plan, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const statement = checkedStatement(text);
  refuseWrite(session.readOnly, statement);
  if (plan !== true) refuseEndless(statement);
  const kind = plan === true ? "show" : statement.kind;
  const paged = kind === "read" && "limit" in page ? page : undefined;

  const { time, later } = timesOf(ctx, session.statementTimeoutMs, kind);
  const queryId = randomUUID();
  const stop = createStop(session.client, queryId, kind);
  const letGo = session.runs.start(runId, stop);
  const run = new Run(session, stop, statement, kind, plan === true ? "EXPLAIN " : "", {
    queryId,
    timeMs: time,
  });
  const began = performance.now();
  const timer = setTimeout(() => void stop.stop("timeout"), Math.max(0, time + later));
  const cancel = (): void => void stop.stop(Date.now() >= ctx.deadline ? "timeout" : "cancelled");
  const ended = (failure?: unknown): void => {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", cancel);
    letGo();
    stop.over(wasStopped(failure));
  };
  ctx.signal.addEventListener("abort", cancel, { once: true });
  if (ctx.signal.aborted) cancel();
  try {
    const rows = run.send(time, paged);
    try {
      const answered = (source: ResultSource, notices: readonly string[]) => ({
        results: [source],
        warnings: notices.map((message) => ({ message })),
        pageApplied: paged !== undefined,
      });
      if (kind === "read") {
        const bound: PageBound = paged ?? { unlimited: true };
        const input = { rows, statement, queryId, send: run.asking, began, ends: began + time, run, page: bound };
        const { source, notices } = await readRows(input, ended);
        return answered(source, notices);
      }
      await rows.begin();
      if (rows.columns !== undefined) return answered(sourceOf(rows, { unlimited: true }, run, ended), []);
      ended();
      return answered(rowsSource([], []), [kind === "insert" ? ROWS_TAKEN : CARRIED_OUT]);
    } catch (error) {
      rows.close();
      throw error;
    }
  } catch (error) {
    const failure = await run.told(error);
    ended(failure);
    throw failure;
  }
}
