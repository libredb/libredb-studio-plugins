/**
 * One run of the editor: the checks its text passes before a socket exists, its session, and what the server did as an
 * answer. Each run has a session of its own, which is closed with its rows.
 */
import {
  type CallContext,
  type ExecuteAnswer,
  type ExecuteRequest,
  type PageBound,
  type ResultSource,
  rowsSource,
} from "@libredb/provider-sdk/calls";
import { connectionError, refusedBeforeSend, SESSION_CLOSED } from "./errors";
import { refuseWrite } from "./read-only";
import { noticesOf, rowsOf } from "./rows";
import type { Runs } from "./runs";
import type { Session } from "./session";
import { checkText, sortOf } from "./statement";
import { StoppableRun } from "./stop";

/** What a stop is left of a call's time, or a quarter of it where there is little. */
const STOP_RESERVE_MS = 5_000;
const LITTLE_TIME_MS = 20_000;
/** The longest time a timer takes, and the most rows a statement can be told to end behind. */
const MAX_INT32 = 2_147_483_647;

export interface RunInput {
  /** Opens the session of the run. */
  readonly open: (signal: AbortSignal) => Promise<Session>;
  readonly runs: Runs;
  readonly readOnly: boolean;
  /** The server's release, by which the read-only gate knows the names it has. */
  readonly release: string;
  readonly statementTimeoutMs: number | undefined;
  readonly request: ExecuteRequest;
  readonly ctx: Pick<CallContext, "deadline" | "signal">;
}

/** The time a run may take before it is stopped, so that the stop itself still fits into the call. */
function timeOf(deadline: number, statementTimeoutMs: number | undefined): number {
  const left = Math.max(0, deadline - Date.now());
  const own = left < LITTLE_TIME_MS ? left * 0.75 : left - STOP_RESERVE_MS;
  return Math.min(own, statementTimeoutMs ?? own, MAX_INT32);
}

/** The row the server ends a result behind, or 0 for none. */
function maxRowsOf(page: PageBound): number {
  if ("unlimited" in page) return 0;
  const last = Math.max(1, page.offset + page.limit);
  return last > MAX_INT32 ? 0 : last;
}

/** A statement that answered no rows; the server counts none for one such as CREATE. */
function changedSource(changed: number): ResultSource {
  return rowsSource([], [], changed === 0 ? undefined : changed);
}

export async function runStatement(input: RunInput): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const { open, runs, readOnly, release, statementTimeoutMs, request, ctx } = input;
  const { statement, page, runId } = request;
  const refusal = checkText(statement) ?? refuseWrite(readOnly, statement, release);
  if (refusal !== undefined) throw refusedBeforeSend(refusal);

  const run = new StoppableRun({ sort: sortOf(statement), writes: !readOnly });
  const forget = runs.start(runId, () => run.stop("cancelled"));
  const onAbort = (): void => {
    const { name } = (ctx.signal.reason ?? {}) as { name?: unknown };
    void run.stop(name === "TimeoutError" ? "timeout" : "cancelled");
  };
  const time = setTimeout(() => void run.stop("timeout"), timeOf(ctx.deadline, statementTimeoutMs));
  let session: Session | undefined;
  const end = (): void => {
    clearTimeout(time);
    ctx.signal.removeEventListener("abort", onAbort);
    forget();
    run.end();
    session?.end(connectionError(SESSION_CLOSED));
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  if (ctx.signal.aborted) onAbort();
  try {
    if (run.opening.aborted) throw run.opening.reason;
    session = await open(run.opening);
    const answer = await run.send(session, statement, maxRowsOf(page));
    if ("changed" in answer) {
      end();
      return { results: [changedSource(answer.changed)], warnings: [], pageApplied: false };
    }
    const { head } = answer;
    return {
      results: [rowsOf({ session, head, page, stopped: () => run.readStop, closed: end })],
      warnings: noticesOf({ session, head }),
      pageApplied: !("unlimited" in page),
    };
  } catch (error) {
    end();
    throw error;
  }
}
