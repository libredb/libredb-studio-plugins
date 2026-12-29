/**
 * One run of the editor: the checks its text passes before a socket exists, its session, and what the server did as an
 * answer. Each run has a session of its own, which is closed with its rows.
 */
import { randomBytes } from "node:crypto";
import {
  type CallContext,
  type ExecuteAnswer,
  type ExecuteRequest,
  type ResultSource,
  rowsSource,
} from "@libredb/provider-sdk/calls";
import { refusedBeforeSend, SESSION_CLOSED, TdengineError } from "./errors";
import { refuseWrite } from "./read-only";
import { rowsOf } from "./rows";
import type { Runs } from "./runs";
import type { Session } from "./session";
import { checkText } from "./statement";
import { StoppableRun } from "./stop";

/** What a stop is left of a call's time, or a quarter of it where there is little. */
const STOP_RESERVE_MS = 5_000;
const LITTLE_TIME_MS = 20_000;
/** The longest time a timer takes. */
const MAX_TIMER_MS = 2_147_483_647;

export interface RunInput {
  /** Opens a session of the connection; `second` for the one a stop works on, which needs no database. */
  readonly open: (signal: AbortSignal, second?: "second") => Promise<Session>;
  readonly runs: Runs;
  readonly readOnly: boolean;
  /** The server's version, by which the read-only gate knows the names it has. */
  readonly version: string | undefined;
  readonly statementTimeoutMs: number | undefined;
  readonly request: ExecuteRequest;
  readonly ctx: Pick<CallContext, "deadline" | "signal">;
}

/** A number for a statement that no other statement of the server is likely to have: 2^32 or more, and exact. */
function statementNumber(): number {
  const number = Number(randomBytes(8).readBigUInt64LE() >> BigInt(11));
  return number < 4_294_967_296 ? number + 4_294_967_296 : number;
}

/** The time a run may take before it is stopped, so that the stop itself still fits into the call. */
function timeOf(deadline: number, statementTimeoutMs: number | undefined): number {
  const left = Math.max(0, deadline - Date.now());
  const own = left < LITTLE_TIME_MS ? left * 0.75 : left - STOP_RESERVE_MS;
  return Math.min(own, statementTimeoutMs ?? own, MAX_TIMER_MS);
}

/** A statement that answered no rows; the server counts none for one such as CREATE. */
function changed(affected: number): ResultSource {
  return rowsSource([], [], affected === 0 ? undefined : affected);
}

export async function runStatement(input: RunInput): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const { open, runs, readOnly, version, statementTimeoutMs, request, ctx } = input;
  const { statement, page, runId, plan } = request;
  const refusal = checkText(statement) ?? refuseWrite(readOnly, statement, version);
  if (refusal !== undefined) throw refusedBeforeSend(refusal);

  const run = new StoppableRun({
    number: statementNumber(),
    writes: !readOnly && plan !== true,
    openSecond: (signal) => open(signal, "second"),
  });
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
    session?.end(new TdengineError("connection", SESSION_CLOSED));
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  if (ctx.signal.aborted) onAbort();
  try {
    session = await open(run.opening);
    const answer = await run.send(session, plan === true ? `EXPLAIN ${statement}` : statement);
    let result: ResultSource;
    if ("affected" in answer) {
      end();
      result = changed(answer.affected);
    } else result = await rowsOf({ session, head: answer.head, page, closed: end });
    return { results: [result], warnings: [], pageApplied: "head" in answer && !("unlimited" in page) };
  } catch (error) {
    end();
    throw error;
  }
}
