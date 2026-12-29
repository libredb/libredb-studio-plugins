/**
 * One run of the editor: the checks its text passes before a socket exists, its session, and what the server did as an
 * answer. Each run has a session of its own, which is closed with its rows.
 */
import {
  type CallContext,
  type ExecuteAnswer,
  type ExecuteRequest,
  type ResultSource,
  rowsSource,
} from "@libredb/provider-sdk/calls";
import type { Dialect } from "./connection-options";
import { IotdbError, type Place, refusedBeforeSend, SESSION_CLOSED } from "./errors";
import { marked, newMark } from "./mark";
import { refuseWrite } from "./read-only";
import { FIRST_FETCH, rowsOf } from "./rows";
import type { Runs } from "./runs";
import type { Session } from "./session";
import { readStatement } from "./statement";
import { StoppableRun } from "./stop";
import type { Precision } from "./values";

/** What a stop is left of a call's time, or a quarter of it where there is little. */
const STOP_RESERVE_MS = 5_000;
const LITTLE_TIME_MS = 20_000;
/** The longest time a timer takes. */
const MAX_TIMER_MS = 2_147_483_647;
const PLAN = "EXPLAIN ";

export interface RunInput {
  /** Opens a session of the connection; `second` for the one a stop works on, which needs no database. */
  readonly open: (signal: AbortSignal, second?: "second") => Promise<Session>;
  readonly runs: Runs;
  readonly dialect: Dialect;
  readonly readOnly: boolean;
  /** The server's version, by which the read-only gate knows the names it has. */
  readonly version: string | undefined;
  readonly precision: Precision;
  readonly statementTimeoutMs: number | undefined;
  readonly request: ExecuteRequest;
  readonly ctx: Pick<CallContext, "deadline" | "signal">;
}

/** The time a run may take before it is stopped, so that the stop itself still fits into the call. */
function timeOf(deadline: number, statementTimeoutMs: number | undefined): number {
  const left = Math.max(0, deadline - Date.now());
  const own = left < LITTLE_TIME_MS ? left * 0.75 : left - STOP_RESERVE_MS;
  return Math.max(1, Math.floor(Math.min(own, statementTimeoutMs ?? own, MAX_TIMER_MS)));
}

/**
 * The place in the text that was sent, from 1 in UTF-16 code units. The server counts code points in a line, from 0 in
 * the tree model and from 1 in the table model, and a line ends at a line feed. One place behind the last sign is the end
 * of the text, where something was missing, and nothing lies behind that.
 */
function positionIn(text: string, { line, column }: Place, dialect: Dialect): number | undefined {
  let start = 0;
  for (let left = line - 1; left > 0; left -= 1) {
    const feed = text.indexOf("\n", start);
    if (feed < 0) return undefined;
    start = feed + 1;
  }
  let at = start;
  for (let left = dialect === "tree" ? column : column - 1; left > 0; left -= 1) {
    if (at >= text.length) return undefined;
    at += text.codePointAt(at)! > 0xffff ? 2 : 1;
  }
  return at + 1;
}

/** The failure with its place in the text of the editor, where the server named one that lies in it. */
function placed(error: unknown, sent: string, front: number, dialect: Dialect): unknown {
  if (!(error instanceof IotdbError) || error.place === undefined) return error;
  const position = (positionIn(sent, error.place, dialect) ?? 0) - front;
  if (position < 1) return error;
  return new IotdbError(error.kind, error.message, error.code, error.place, position);
}

export async function runStatement(input: RunInput): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const { open, runs, dialect, readOnly, version, precision, statementTimeoutMs, request, ctx } = input;
  const { statement, page, runId, plan } = request;
  const read = readStatement(statement, dialect);
  if ("refusal" in read) throw refusedBeforeSend(read.refusal);
  const front = plan === true ? PLAN : "";
  const text = `${front}${read.sent}`;
  const noRead = refuseWrite(text, dialect, version);
  if (readOnly && noRead !== undefined) throw refusedBeforeSend(noRead);

  const mark = newMark();
  const run = new StoppableRun({ mark, writes: noRead !== undefined, openSecond: (signal) => open(signal, "second") });
  const forget = runs.start(runId, () => run.stop("cancelled"));
  const onAbort = (): void => {
    const { name } = (ctx.signal.reason ?? {}) as { name?: unknown };
    void run.stop(name === "TimeoutError" ? "timeout" : "cancelled");
  };
  const timeoutMs = timeOf(ctx.deadline, statementTimeoutMs);
  const time = setTimeout(() => void run.stop("timeout"), timeoutMs);
  let session: Session | undefined;
  const end = (): void => {
    clearTimeout(time);
    ctx.signal.removeEventListener("abort", onAbort);
    forget();
    run.end();
  };
  const closed = new IotdbError("connection", SESSION_CLOSED);
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  if (ctx.signal.aborted) onAbort();
  try {
    session = await open(run.opening);
    const answer = await run.send(session, marked(text, mark), { fetchSize: FIRST_FETCH, timeoutMs });
    if ("done" in answer) {
      end();
      session.end(closed);
      return { results: [rowsSource([], [])], warnings: [], pageApplied: false };
    }
    const { head } = answer;
    const own = session;
    const result: ResultSource = await rowsOf({
      head,
      part: (fetchSize) => run.part(fetchSize),
      precision,
      page,
      closed(unread) {
        end();
        own.end(closed, unread ? head : undefined);
      },
    });
    return { results: [result], warnings: [], pageApplied: !("unlimited" in page) };
  } catch (error) {
    end();
    session?.end(closed);
    throw placed(error, text, front.length, dialect);
  }
}
