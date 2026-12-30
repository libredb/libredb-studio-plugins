/**
 * One run of the editor: the checks its text passes before a socket exists, its connection, and what the server did as
 * an answer. Each run has a connection of its own, which is closed with its rows.
 */
import {
  type CallContext,
  type ExecuteAnswer,
  type ExecuteRequest,
  type ResultSource,
  rowsSource,
} from "@libredb/provider-sdk/calls";
import { connectionError, IgniteError, refusedBeforeSend, SESSION_CLOSED, unsettled } from "./errors";
import type { Engine } from "./functions";
import { type Part, readPart } from "./parts";
import { holdsRowChange, readsRows, refuseWrite } from "./read-only";
import { partRowsOf, rowsOf } from "./rows";
import type { Runs } from "./runs";
import type { Session, StatementAnswer } from "./session";
import { checkText, tokensOf } from "./statement";
import { StoppableRun } from "./stop";

/** What a stop is left of a call's time, or a quarter of it where there is little. */
const STOP_RESERVE_MS = 5_000;
const LITTLE_TIME_MS = 20_000;
/** The longest time a timer takes. */
const MAX_TIMER_MS = 2_147_483_647;

/** The one column of the answer to a write, by the engine that carried it out. */
const COUNT_COLUMNS: ReadonlySet<string | undefined> = new Set(["UPDATED", "ROWCOUNT"]);
const BIGINT = 4;
const OTHER_FORM = "The server answered this statement in a form this package does not know.";

export interface RunInput {
  readonly open: (signal: AbortSignal) => Promise<Session>;
  readonly runs: Runs;
  readonly readOnly: boolean;
  /** The server's version, by which the read-only gate knows the names it has. */
  readonly version: string | undefined;
  /** The engine it reads a statement with that names none, by which the gate knows them too. */
  readonly engine: Engine | undefined;
  readonly statementTimeoutMs: number | undefined;
  readonly request: ExecuteRequest;
  readonly ctx: Pick<CallContext, "deadline" | "signal">;
}

/** The time a run may take before it is stopped, so that the stop itself still fits into the call. */
function timeOf(deadline: number, statementTimeoutMs: number | undefined): number {
  const left = Math.max(0, deadline - Date.now());
  const own = left < LITTLE_TIME_MS ? left * 0.75 : left - STOP_RESERVE_MS;
  return Math.min(own, statementTimeoutMs ?? own, MAX_TIMER_MS);
}

/** The rows a write changed, 0 for a statement such as CREATE, or undefined for an answer of another form. */
function changedOf({ columns }: StatementAnswer, part: Part): number | undefined {
  if (columns.length !== 1 || !COUNT_COLUMNS.has(columns[0]) || part.rows !== 1 || part.more) return undefined;
  const first = part.first(0);
  return first?.code === BIGINT ? Number(first.cell) : undefined;
}

/** The part that came with an answer; a write whose answer cannot be read was carried out all the same. */
function firstPart({ part, columns }: StatementAnswer, partRows: number, read: boolean): Part {
  try {
    return readPart(part, columns.length, partRows);
  } catch (error) {
    throw read || !(error instanceof IgniteError) ? error : unsettled(error);
  }
}

export async function runStatement(input: RunInput): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const { open, runs, readOnly, version, engine, statementTimeoutMs, request, ctx } = input;
  const { statement, page, runId, plan } = request;
  const checked = checkText(statement);
  if ("refusal" in checked) throw refusedBeforeSend(checked.refusal);
  const { sql } = checked;
  const refusal = refuseWrite(readOnly, sql, { version, engine });
  if (refusal !== undefined) throw refusedBeforeSend(refusal);

  const tokens = tokensOf(sql);
  const answersRows = plan === true || readsRows(tokens).reads;
  const changesRows = plan !== true && holdsRowChange(tokens);
  const read = plan === true || refuseWrite(true, sql, { version, engine }) === undefined;
  const run = new StoppableRun({ read, answersRows, changesRows });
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
    session = await open(run.opening);
    const partRows = partRowsOf(page);
    const answer = await run.send(session, plan === true ? `EXPLAIN PLAN FOR ${sql}` : sql, partRows);
    const part = firstPart(answer, partRows, read);
    const changed = answersRows ? undefined : changedOf(answer, part);
    let result: ResultSource;
    let notices: readonly string[] = [];
    if (changed !== undefined) {
      end();
      result = rowsSource([], [], changed === 0 && !changesRows ? undefined : changed);
    } else {
      const rows = await rowsOf({ session, answer, part, page, closed: end }).catch((error: unknown) => {
        throw read || !(error instanceof IgniteError) ? error : unsettled(error);
      });
      result = rows.source;
      notices = answersRows ? rows.notices : [OTHER_FORM, ...rows.notices];
    }
    return {
      results: [result],
      warnings: notices.map((message) => ({ message })),
      pageApplied: changed === undefined && !("unlimited" in page),
    };
  } catch (error) {
    end();
    throw error;
  }
}
