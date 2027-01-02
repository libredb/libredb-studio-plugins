/**
 * One run of the editor's text: held to the gate, sent once with its mark in front, and read as Studio asks for its
 * rows.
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
import type { Client, CratedbRequest } from "./client";
import { asSentence, CratedbError, type FailureFacts, refusedBeforeSend, toThrown } from "./errors";
import { newMark } from "./mark";
import type { Missing } from "./missing";
import { type Front, frontOf, refuseWrite } from "./read-only";
import { refreshBehind } from "./refresh";
import { AnswerRows } from "./rows";
import type { Runs } from "./runs";
import { createStop, type LeftRunning, type Stop } from "./stop";
import { columnsOf } from "./values";

export interface RunSession {
  readonly client: Client;
  readonly runs: Runs;
  readonly missing: Missing;
  readonly readOnly: boolean;
  readonly statementTimeoutMs: number | undefined;
}

const MAX_TEXT_MIB = 1;
const TEXT_TOO_LARGE = `The text is larger than ${MAX_TEXT_MIB} MiB, the most one run takes. Nothing was sent.`;
const HALF_CHARACTER = "The text holds half of a character, which cannot be sent as it is. Nothing was sent.";

/** The time kept at the end of a call, so a statement that is out of time is still ended inside it. */
const KEPT_MS = 3_000;
/** What is kept of a call that has little time: the last quarter. */
const KEPT_SHARE = 0.25;

const NEVER_SENT = {
  cancelled: "The statement was cancelled before it was sent. Nothing was run.",
  timeout: "The statement's time ended before it was sent. Nothing was run.",
} as const;
const ENDED = {
  cancelled: "The server ended the statement.",
  timeout: "The statement took longer than its time, and the server ended it.",
} as const;
const STAYS = " Rows it had stored by then stay.";
const CLOSED = {
  cancelled: "The statement was cancelled.",
  timeout: "The statement took longer than its time, so it was ended.",
} as const;
const LEFT: Readonly<Record<LeftRunning, string>> = {
  "not-readable":
    "The statement may still run on the server: this user may not read sys.jobs, which a cancel needs. GRANT DQL ON TABLE sys.jobs lets it.",
  "takes-no-kill": "The statement may still run on the server: this node takes no KILL.",
  "not-listed":
    "The statement may still run on the server, which does not list it. Look whether its setting stats.enabled is on.",
  "not-confirmed":
    "The server did not confirm the cancel, so the statement may still run there. Look for it in sys.jobs.",
};
const MAY_HAVE_RUN =
  "The statement may have been carried out, in whole or in part. Look at the data before you run it again.";

const CARRIED_OUT = "The statement was carried out.";
const HELD_ONCE = `${CARRIED_OUT} It held for this request alone, since each statement is sent on its own.`;
const NOT_COUNTED = `${CARRIED_OUT} The server does not say how many rows it changed.`;
/** How long the refresh behind an edit of a cell is waited for. With a shard away the server takes a minute for it. */
const REFRESH_MS = 2_000;
const SHOWS_LATER =
  "A table shows its changes to other statements after its next refresh, which comes every second unless it is set otherwise. REFRESH TABLE shows them at once.";

/** The statements whose answer counts rows. */
const COUNTED: ReadonlySet<string> = new Set(["INSERT", "UPDATE", "DELETE", "COPY"]);
/** The statements that change their own connection alone. */
const OF_SESSION: ReadonlySet<string> = new Set(
  "SET RESET BEGIN START COMMIT END DECLARE FETCH CLOSE DEALLOCATE DISCARD".split(" "),
);

/** How long a statement may take: its own bound, or the call's time without what a stop needs of it. */
function timeOf(ctx: CallContext, bound = Number.POSITIVE_INFINITY): number {
  const left = ctx.deadline - Date.now();
  return Math.min(bound, left - Math.min(KEPT_MS, left * KEPT_SHARE), 2 ** 31 - 1);
}

/** A text as it is sent, and the way back from a place in it to one in the text of the user. */
interface Sent {
  /** The text of the user. */
  readonly text: string;
  readonly request: CratedbRequest;
  readonly word: string;
  /** Whether the statement changes its own connection alone. */
  readonly holdsOnce: boolean;
  positionOf(place: FailureFacts["place"]): number | undefined;
}

/** The text behind the gate, which every run and every plan passes. */
function sentOf(readOnly: boolean, text: string, isPlan: boolean, mark: string): Sent {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_MIB * 1_048_576) throw refusedBeforeSend(TEXT_TOO_LARGE);
  if (!text.isWellFormed()) throw refusedBeforeSend(HALF_CHARACTER);
  const { start, word, isRead }: Front = refuseWrite({ readOnly, text, isPlan });
  const before = `${mark}${isPlan ? "EXPLAIN " : ""}`;
  const ofServer =
    /^(?:RE)?SET$/.test(word) && /^(?:GLOBAL|LICENSE)$/.test(frontOf(text.slice(start + word.length)).word);
  return {
    text,
    request: { sql: `${before}${text.slice(start)}`, changesSession: !isRead && !isPlan },
    word: isPlan ? "EXPLAIN" : word,
    holdsOnce: OF_SESSION.has(word) && !ofServer,
    positionOf: (place) => (place === undefined ? undefined : positionIn(text, start, before.length, place)),
  };
}

/**
 * The position in `text`, from 1, of a place in what was sent: `before` and then `text` from `start` on. The server
 * ends a line at a line feed alone, and counts a letter of two units as one.
 */
function positionIn(
  text: string,
  start: number,
  before: number,
  [line, column]: readonly [line: number, column: number],
): number | undefined {
  let at = start;
  for (let left = line - 1; left > 0; left -= 1) {
    const end = text.indexOf("\n", at);
    if (end === -1) return undefined;
    at = end + 1;
  }
  for (let left = column - 1 - (line === 1 ? before : 0); left > 0; left -= 1) {
    at += (text.codePointAt(at) ?? 0) > 0xffff ? 2 : 1;
  }
  return at > text.length ? undefined : at + 1;
}

/** `message` with the line and the column an editor shows for `position` in `text`. */
function placed(message: string, text: string, position: number | undefined): string {
  if (position === undefined) return message;
  const lines = text.slice(0, position - 1).split(/\r\n|\r|\n/);
  return `Line ${lines.length}, column ${(lines.at(-1)?.length ?? 0) + 1}: ${message}`;
}

/** One statement on its way, and what its failures mean. */
class Run {
  constructor(
    private readonly client: Client,
    private readonly stop: Stop,
    private readonly sent: Sent,
  ) {}

  /** Sends the statement; answers its rows once the first ones came. */
  async start(): Promise<AnswerRows> {
    const { unsent: signalUntilSent, cut: signal } = this.stop;
    this.stop.sending();
    const answer = await this.client.sendForParts(this.sent.request, { signal, signalUntilSent });
    const rows = new AnswerRows(answer);
    try {
      await rows.begin(() => this.stop.reading());
      return rows;
    } catch (error) {
      rows.close();
      throw error;
    }
  }

  /** A failure as the user is told it, by how far the statement had come and why it was stopped. */
  told(error: unknown): unknown {
    const failure = this.client.worded(error);
    if (!(failure instanceof CratedbError)) return failure;
    const { reason, left, phase } = this.stop;
    const { kind, message, facts } = failure;
    const mayWrite = this.sent.request.changesSession === true;
    if (reason !== undefined) {
      if (facts.isKilled === true) return new CratedbError(reason, `${ENDED[reason]}${mayWrite ? STAYS : ""}`);
      if (kind === "cancelled") {
        if (facts.neverSent === true) return new CratedbError(reason, NEVER_SENT[reason]);
        if (left !== undefined) return new CratedbError("connection", LEFT[left]);
        return new CratedbError(reason, CLOSED[reason]);
      }
    }
    if (facts.isKilled === true && mayWrite) return new CratedbError(kind, `${message}${STAYS}`, facts);
    const mayHaveRun = facts.unsettled === true && phase === "sent" && mayWrite;
    if (mayHaveRun) return new CratedbError(kind, `${asSentence(message)} ${MAY_HAVE_RUN}`, facts);
    const position = this.sent.positionOf(facts.place);
    return new CratedbError(kind, placed(message, this.sent.text, position), facts, position);
  }
}

/** Whether a run that ended with `failure` was ended by its stop. */
const wasStopped = (failure: unknown): boolean =>
  failure instanceof CratedbError && (failure.kind === "cancelled" || failure.kind === "timeout");

/**
 * The rows as Studio pulls them, no more than it asked for; `ended` is told the failure that ended them, or nothing.
 */
function sourceOf(rows: AnswerRows, page: PageBound, run: Run, ended: (failure?: unknown) => void): ResultSource {
  let left = "limit" in page ? page.limit : Number.POSITIVE_INFINITY;
  let isCut = false;
  const close = (failure?: unknown): void => {
    rows.close();
    ended(failure);
  };
  // Said at once where the last row is here already.
  const stated = rows.rowCount === undefined || rows.rowCount > left ? {} : { rowCount: rows.rowCount };
  const reader = {
    // Asked for with each part, since a later one may hold the first of them.
    get textPlaces() {
      return rows.textPlaces;
    },
    async read() {
      try {
        const batch = await rows.next();
        if (batch.rows.length < left || (batch.rows.length === left && batch.done)) {
          left -= batch.rows.length;
          return batch;
        }
        isCut = true;
        return { rows: batch.rows.slice(0, left), done: true };
      } catch (error) {
        const failure = run.told(error);
        close(failure);
        throw toThrown(failure);
      }
    },
    async close() {
      const { rowCount } = rows;
      close();
      return isCut || rowCount === undefined ? {} : { rowCount };
    },
  };
  return readerSource(columnsOf(rows.columns), reader, stated);
}

/** What a statement without columns came to. */
function doneOf({ word, holdsOnce }: Sent, affected = -1): Pick<ExecuteAnswer, "results" | "warnings"> {
  if (COUNTED.has(word) && affected >= 0) return { results: [rowsSource([], [], affected)], warnings: [] };
  const message = COUNTED.has(word) ? NOT_COUNTED : holdsOnce ? HELD_ONCE : CARRIED_OUT;
  return { results: [rowsSource([], [])], warnings: [{ message }] };
}

/** Whether the next statement finds what the edit of a cell changed, since the table was refreshed behind it. */
async function isShownNow(client: Client, statement: string, { signal, deadline }: CallContext): Promise<boolean> {
  const sql = refreshBehind(statement);
  if (sql === undefined) return false;
  try {
    await client.send({ sql }, { signal, timeoutMs: Math.min(REFRESH_MS, deadline - Date.now()) });
    return true;
  } catch {
    // The edit is carried out all the same, and the notice beside it says when it is shown.
    return false;
  }
}

export async function runStatement(
  session: RunSession,
  { statement, page, plan, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const mark = newMark();
  const sent = sentOf(session.readOnly, statement, plan === true, mark);
  const stop = createStop(session.client, mark);
  const run = new Run(session.client, stop, sent);
  const letGo = session.runs.start(runId, stop);
  const timer = setTimeout(() => void stop.stop("timeout"), Math.max(0, timeOf(ctx, session.statementTimeoutMs)));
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
    const noticeOf = session.missing.beside(sent.word);
    const rows = await run.start();
    const hasColumns = rows.columns.length > 0;
    if (!hasColumns) {
      rows.close();
      ended();
    }
    const isShown = (rows.affected ?? 0) > 0 && !hasColumns && (await isShownNow(session.client, statement, ctx));
    const notice = await noticeOf();
    const notices = [notice, COUNTED.has(sent.word) && !isShown ? SHOWS_LATER : undefined].flatMap((message) =>
      message === undefined ? [] : [{ message }],
    );
    if (hasColumns) {
      return { results: [sourceOf(rows, page, run, ended)], warnings: notices, pageApplied: "limit" in page };
    }
    const { results, warnings } = doneOf(sent, rows.affected);
    return { results, warnings: [...warnings, ...notices], pageApplied: false };
  } catch (error) {
    const failure = run.told(error);
    ended(failure);
    throw failure;
  }
}
