/**
 * One run of one statement, of the editor or of a maintenance operation: read, held to the gate, sent once and answered
 * whole, since rqlite has no cursor. The page stands in the statement itself, where Studio wrote it.
 *
 * What is told of a write is what is known of it. A write that was sent and has no answer may have been carried out,
 * and one that was answered behind the stop of its run was.
 */
import { type CallContext, type ExecuteAnswer, type ExecuteRequest, rowsSource } from "@libredb/provider-sdk/calls";
import type { Outcome } from "./answer";
import type { Client, Send } from "./client";
import { MAY_HAVE_RUN, notRqlite, RqliteError, toldOfWrite } from "./errors";
import { changesRows, type Verdict, verdictOf } from "./gate";
import { refuseWrite } from "./read-only";
import { type Shown, shownRows } from "./rows";
import type { Runs } from "./runs";
import { createStop, type StopReason } from "./stop";
import { readText, type Token } from "./texts";

export interface RunSession {
  readonly client: Client;
  readonly runs: Runs;
  readonly readOnly: boolean;
  readonly statementTimeoutMs: number | undefined;
  /** The names of the server's functions that this package does not know, asked for once. */
  readonly unknownFunctions: (send: Send) => Promise<ReadonlySet<string>>;
}

/** How long the answer to a write is waited for once its run was stopped, and what the call needs behind that. */
const GRACE_MS = 5_000;
const ANSWER_MS = 250;
/** What is kept of a call that has little time: the last quarter. */
const KEPT_SHARE = 0.25;

const NOT_SENT: Readonly<Record<StopReason, string>> = {
  cancelled: "The statement was cancelled before it was sent. Nothing was run.",
  timeout: "The statement's time ended before it was sent. Nothing was run.",
};
const ENDED: Readonly<Record<StopReason, string>> = {
  cancelled: "The statement was cancelled.",
  timeout: "The statement took longer than its time, so it was ended.",
};
const OPEN: Readonly<Record<StopReason, string>> = {
  cancelled: `The statement was cancelled, but it had been sent, and ${MAY_HAVE_RUN}`,
  timeout: `The statement took longer than its time, but it had been sent, and ${MAY_HAVE_RUN}`,
};
const CARRIED_OUT: Readonly<Record<StopReason, string>> = {
  cancelled: "The statement had been sent when it was cancelled, and rqlite carried it out.",
  timeout: "The statement took longer than its time, and rqlite carried it out.",
};

export interface Ran {
  readonly outcome: Exclude<Outcome, { readonly refusal: RqliteError }>;
  readonly verdict: Verdict;
  /** What to say of a write that was carried out although its run was stopped. */
  readonly late: string | undefined;
}

/** How long a statement may take: its own bound, or the call's time without what is kept behind it. */
function timeOf({ deadline }: CallContext, { route }: Verdict, bound = Number.POSITIVE_INFINITY): number {
  const left = deadline - Date.now();
  const kept = route === "write" ? GRACE_MS + ANSWER_MS : ANSWER_MS;
  return Math.min(bound, left - Math.min(kept, left * KEPT_SHARE), 2 ** 31 - 1);
}

/** A failure as the user is told it, where a stop was what ended the run. */
function told(error: unknown, reason: StopReason | undefined, { route }: Verdict): unknown {
  if (!(error instanceof RqliteError) || error.fate === undefined) return error;
  const stopped = reason ?? (error.kind === "timeout" ? "timeout" : undefined);
  if (stopped === undefined || !/^(?:cancelled|timeout)$/.test(error.kind)) return error;
  if (error.fate === "not-sent") return reason === undefined ? error : new RqliteError(stopped, NOT_SENT[stopped]);
  return new RqliteError(stopped, (route === "write" ? OPEN : ENDED)[stopped]);
}

const wasStopped = (error: unknown): boolean =>
  error instanceof RqliteError && (error.kind === "cancelled" || error.kind === "timeout");

/**
 * Whether an outcome is one of the statement: a read is answered with columns, and a write only where it asks for them.
 * A write that holds the word as a name is answered without.
 */
function isOf(outcome: Outcome, { route }: Verdict, tokens: readonly Token[]): boolean {
  if (route === "read") return "columns" in outcome;
  return !("columns" in outcome) || tokens.some(({ value }) => value.toUpperCase() === "RETURNING");
}

/** Runs the one statement of `text`. */
export async function runOne(session: RunSession, text: string, ctx: CallContext, runId?: string): Promise<Ran> {
  const { client, readOnly, runs, statementTimeoutMs, unknownFunctions } = session;
  const reading = readText(text);
  const verdict = verdictOf(reading);
  const stop = createStop();
  const letGo = runs.start(runId, stop);
  const ends = performance.now() + timeOf(ctx, verdict, statementTimeoutMs);
  const send: Send = (request) =>
    client.send(request, {
      signal: stop.signal,
      timeoutMs: ends - performance.now(),
      graceMs: () => Math.min(GRACE_MS, ctx.deadline - Date.now() - ANSWER_MS),
    });
  const cancel = (): void => void stop.stop(Date.now() >= ctx.deadline ? "timeout" : "cancelled");
  ctx.signal.addEventListener("abort", cancel, { once: true });
  if (ctx.signal.aborted) cancel();
  let failure: unknown;
  try {
    await refuseWrite({ readOnly, verdict, tokens: reading.tokens, unknown: () => unknownFunctions(send) });
    const { statement } = reading;
    const { outcomes } = await send(
      verdict.route === "write" ? { route: "write", statement } : { route: "read", statements: [statement] },
    );
    const outcome = outcomes[0] as Outcome;
    if ("refusal" in outcome) throw outcome.refusal;
    if (!isOf(outcome, verdict, reading.tokens)) {
      throw verdict.route === "write" ? toldOfWrite(notRqlite()) : notRqlite();
    }
    const stopped = stop.reason ?? (performance.now() >= ends ? "timeout" : undefined);
    return { outcome, verdict, late: stopped && verdict.route === "write" ? CARRIED_OUT[stopped] : undefined };
  } catch (error) {
    failure = told(error, stop.reason, verdict);
    throw failure;
  } finally {
    ctx.signal.removeEventListener("abort", cancel);
    letGo();
    stop.over(wasStopped(failure));
  }
}

function shownOf(outcome: Ran["outcome"], { route }: Verdict): Shown {
  if (!("columns" in outcome)) return { columns: [], rows: [], notices: [] };
  try {
    return shownRows(outcome);
  } catch (error) {
    throw route === "write" && error instanceof RqliteError ? toldOfWrite(error) : error;
  }
}

export async function runStatement(
  session: RunSession,
  { statement: text, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const { outcome, verdict, late } = await runOne(session, text, ctx, runId);
  const { columns, rows, notices } = shownOf(outcome, verdict);
  const changed = "changed" in outcome && changesRows(verdict) ? outcome.changed : undefined;
  return {
    results: [rowsSource(columns, rows, changed)],
    warnings: [...(late === undefined ? [] : [late]), ...notices].map((message) => ({ message })),
    pageApplied: false,
  };
}
