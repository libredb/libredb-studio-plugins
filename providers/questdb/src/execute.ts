/**
 * One run of the editor's text: held to the gate, sent once with its mark in front, and read as Studio asks for its
 * rows. The page goes beside the text, so every form of QuestDB pages and none is rewritten.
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
import type { Client, QuestdbRequest, Send } from "./client";
import { holdsAnother } from "./comments";
import { asSentence, QuestdbError, refusedBeforeSend, toThrown } from "./errors";
import { newMark } from "./mark";
import { NO_STATEMENT, refuseWrite } from "./read-only";
import { failureOf } from "./refusals";
import { AnswerRows } from "./rows";
import type { Runs } from "./runs";
import { createStop, type Stop } from "./stop";
import { binaryNotice, columnsOf } from "./values";

export interface RunSession {
  readonly client: Client;
  readonly runs: Runs;
  readonly readOnly: boolean;
  readonly secretForms: readonly string[];
  readonly statementTimeoutMs: number | undefined;
  readonly functions: (send: Send) => Promise<readonly string[]>;
}

const MAX_TEXT_MIB = 1;
const TEXT_TOO_LARGE = `The text is larger than ${MAX_TEXT_MIB} MiB, the most one run takes. Nothing was sent.`;
const ONE_ONLY = "QuestDB takes one statement in a request. Run them one by one. Nothing was sent.";
const HALF_CHARACTER = "The text holds half of a character, which cannot be sent as it is. Nothing was sent.";

/** The time kept at the end of a call, so a write that is out of time is still ended inside it. */
const KEPT_MS = 3_000;
/** What is kept of a call that has little time: the last quarter. */
const KEPT_SHARE = 0.25;

const UNCONFIRMED =
  "The server did not confirm the cancel, so the statement may still run there. Look for it under Sessions.";
const NEVER_SENT = {
  cancelled: "The statement was cancelled before it was sent. Nothing was run.",
  timeout: "The statement's time ended before it was sent. Nothing was run.",
} as const;
const ENDED = {
  cancelled: "The server ended the statement. Rows an INSERT had stored by then stay.",
  timeout: "The statement took longer than its time, and the server ended it. Rows an INSERT had stored by then stay.",
} as const;
const CLOSED = {
  cancelled: "The statement was cancelled.",
  timeout: "The statement took longer than its time, so it was ended.",
} as const;
const MAY_HAVE_RUN = "The statement may have been carried out. Look at the data before you run it again.";
const CARRIED_OUT = "The statement was carried out. QuestDB states no number of rows for it.";
const SHOWS_LATER = "In a table with WAL the change shows a moment later.";

/** How long a statement may take: its own bound, or the call's time without what a stop needs of it. */
function timeOf(ctx: CallContext, bound = Number.POSITIVE_INFINITY): number {
  const left = ctx.deadline - Date.now();
  return Math.min(bound, left - Math.min(KEPT_MS, left * KEPT_SHARE), 2 ** 31 - 1);
}

/** The page as the server takes it, its rows counted from 1. It answers one row for a page of none. */
function limitOf(page: PageBound): string | undefined {
  if ("unlimited" in page) return undefined;
  return `${page.offset + 1},${page.offset + Math.max(page.limit, 1)}`;
}

/** One statement on its way: what it was sent as, and what its failures mean. */
class Run {
  readonly sent: string;
  readonly request: QuestdbRequest;

  constructor(
    private readonly session: RunSession,
    private readonly stop: Stop,
    private readonly text: string,
    private readonly front: string,
    page: PageBound,
  ) {
    this.sent = `${front}${text}`;
    const limit = limitOf(page);
    this.request = { route: "exec", sql: this.sent, ...(limit === undefined ? {} : { limit }) };
  }

  /** Passes the gate and sends the statement; answers its rows once the first ones came. */
  async start(timeOfRun: () => number): Promise<AnswerRows> {
    const { client, readOnly, functions, secretForms } = this.session;
    const send: Send = (request) => client.send(request, { signal: this.stop.unsent, timeoutMs: timeOfRun() });
    await refuseWrite({ readOnly, text: this.text, sent: this.sent, send, functions: () => functions(send) });
    this.stop.sending();
    const { unsent: signalUntilSent, cut: signal } = this.stop;
    const answer = await client.sendForParts(this.request, { signal, signalUntilSent, timeoutMs: timeOfRun() });
    try {
      // An error is one object with nothing beside it, whatever the status it came with.
      const rows = new AnswerRows({
        answer,
        failure: (error) => failureOf(error, secretForms, { status: answer.status }),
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
    const failure = this.session.client.worded(error, this.request, 0);
    if (!(failure instanceof QuestdbError)) return failure;
    const { reason, unconfirmed, phase } = this.stop;
    const { kind, message, facts } = failure;
    if (reason !== undefined && facts.neverSent === true && kind === "cancelled") {
      return new QuestdbError(reason, NEVER_SENT[reason]);
    }
    if (unconfirmed) return new QuestdbError("connection", UNCONFIRMED);
    if (reason !== undefined && kind === "cancelled") {
      // What this side ended says so by having no answer.
      if (facts.unsettled !== true) return new QuestdbError(reason, ENDED[reason]);
      return new QuestdbError(reason, (phase === "asking" ? NEVER_SENT : CLOSED)[reason]);
    }
    const mayHaveRun = facts.unsettled === true && phase === "sent" && !this.session.readOnly;
    return mayHaveRun ? new QuestdbError(kind, `${asSentence(message)} ${MAY_HAVE_RUN}`) : this.placed(failure);
  }

  /** `failure` with its place in the user's text, where it is in there. */
  private placed(failure: QuestdbError): QuestdbError {
    const { at } = failure.facts;
    const position = at === undefined ? 0 : at + 1 - this.front.length;
    if (position < 1 || position > this.text.length + 1) return failure;
    return new QuestdbError(failure.kind, failure.message, failure.facts, position);
  }
}

/** Whether a run that ended with `failure` was ended by its stop. */
const wasStopped = (failure: unknown): boolean =>
  failure instanceof QuestdbError && (failure.kind === "cancelled" || failure.kind === "timeout");

function checkText(text: string): void {
  if (text.trim() === "") throw refusedBeforeSend(NO_STATEMENT);
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_MIB * 1_048_576) throw refusedBeforeSend(TEXT_TOO_LARGE);
  if (!text.isWellFormed()) throw refusedBeforeSend(HALF_CHARACTER);
  if (holdsAnother(text)) throw refusedBeforeSend(ONE_ONLY);
}

/** The rows as Studio pulls them; `ended` is told the failure that ended them, or nothing. */
function sourceOf(rows: AnswerRows, page: PageBound, run: Run, ended: (failure?: unknown) => void): ResultSource {
  const columns = columnsOf(rows.columns ?? []);
  const close = (failure?: unknown): void => {
    rows.close();
    ended(failure);
  };
  if ("limit" in page && page.limit === 0) {
    close();
    return rowsSource(columns, []);
  }
  /** The number of the statement's rows, where these are all of them: before a later page and behind a full one are more. */
  const count = (): number | undefined => {
    const { rowCount } = rows;
    if (rowCount === undefined || "unlimited" in page) return rowCount;
    return page.offset === 0 && rowCount < page.limit ? rowCount : undefined;
  };
  // One of them whose arrays stay text is said of at the end.
  if (rows.rowCount !== undefined && rows.textPlaces.size === 0) {
    const source = rowsSource(columns, rows.take(), count());
    close();
    return source;
  }
  return readerSource(columns, {
    textPlaces: rows.textPlaces,
    async read() {
      try {
        return await rows.next();
      } catch (error) {
        const failure = run.told(error);
        close(failure);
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

export async function runStatement(
  session: RunSession,
  { statement: text, page, plan, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  checkText(text);
  const mark = newMark();
  const stop = createStop(session.client, mark, session.readOnly);
  const letGo = session.runs.start(runId, stop);
  const run = new Run(session, stop, text, `${mark}${plan === true ? "EXPLAIN " : ""}`, page);
  const ends = performance.now() + timeOf(ctx, session.statementTimeoutMs);
  const timer = setTimeout(() => void stop.stop("timeout"), Math.max(0, ends - performance.now()));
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
    const rows = await run.start(() => ends - performance.now());
    const { columns, write } = rows;
    if (columns === undefined) {
      ended();
      const messages = write === "dml" ? [CARRIED_OUT, SHOWS_LATER] : [CARRIED_OUT];
      return { results: [rowsSource([], [])], warnings: messages.map((message) => ({ message })), pageApplied: false };
    }
    const notice = binaryNotice(columns);
    return {
      results: [sourceOf(rows, page, run, ended)],
      warnings: notice === undefined ? [] : [{ message: notice }],
      pageApplied: !("unlimited" in page),
    };
  } catch (error) {
    const failure = run.told(error);
    ended(failure);
    throw failure;
  }
}
