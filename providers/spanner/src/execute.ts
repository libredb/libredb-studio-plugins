/**
 * One run of the editor's text: checked before anything is sent, then a query, a write or a change of the schema. A
 * stop is told as what the server says of it, or after nine seconds as what is not known.
 */
import type { CallContext, ExecuteRequest } from "@libredb/provider-sdk/calls";
import type { SpannerClient } from "./client";
import type { Dialect } from "./connection-options";
import { runSchemaChange } from "./ddl";
import { refusedBeforeSend, SpannerError } from "./errors";
import type { LaneAnswer, LaneInput } from "./lane";
import { runQuery } from "./query";
import { refuseWrite } from "./read-only";
import { type Ending, type Run, type Runs, StoppedRun } from "./runs";
import type { Sessions } from "./sessions";
import { readStatement } from "./statement-kind";
import { runWrite } from "./write";

export interface StatementSession {
  readonly client: SpannerClient;
  readonly sessions: Sessions;
  readonly runs: Runs;
  readonly dialect: Dialect;
  readonly databaseName: string;
  readonly readOnly: boolean;
  readonly statementTimeoutMs: number | undefined;
  readonly budgetFor: LaneInput["budgetFor"];
  readonly pace: number;
}

const EXECUTE_SENTENCES = Object.freeze({
  offset:
    "This connection reads a result from its first row alone. Write LIMIT and OFFSET into the statement. Nothing was sent.",
  params: "This connection sends a statement as it is written and takes no values for parameters. Nothing was sent.",
  time: "The statement did not end within its time.",
  ownTime: (seconds: number) =>
    `The statement ran longer than the connection's query timeout of ${seconds} s. Raise Query Timeout (ms) on the connection to allow longer ones.`,
  closed: "The connection was closed.",
});
const S = EXECUTE_SENTENCES;

/** What a stopped run is told as. */
function toldOf(run: Run, { stopped, sentence = "" }: Ending, seconds: number | undefined): SpannerError {
  if (run.cause === "time") {
    return new SpannerError("timeout", `${seconds === undefined ? S.time : S.ownTime(seconds)} ${sentence}`);
  }
  if (run.cause === "close") return new SpannerError("connection", `${S.closed} ${sentence}`);
  return new SpannerError(stopped ? "cancelled" : "query", sentence);
}

/** Stops the run when the caller goes or its time is over, until the run is over. */
function stopsWith(run: Run, signal: AbortSignal, deadline: number): void {
  // A caller's own timer can fire a little before the time it was set for.
  const stop = (): void => run.stop(Date.now() >= deadline - 50 ? "time" : "caller");
  if (signal.aborted) stop();
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => run.stop("time"), Math.max(0, deadline - Date.now()));
  void run.settled.then(() => {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  });
}

export async function runStatement(
  session: StatementSession,
  { statement: typed, page, runId, params }: ExecuteRequest,
  ctx: Pick<CallContext, "signal" | "deadline">,
): Promise<LaneAnswer> {
  const { client, sessions, runs, dialect, databaseName, readOnly, statementTimeoutMs, budgetFor, pace } = session;
  if (!("unlimited" in page) && page.offset !== 0) throw new SpannerError("offset-unsupported", S.offset);
  if (params !== undefined && params.length > 0) throw refusedBeforeSend(S.params);
  const statement = readStatement(typed, dialect);
  if (readOnly) refuseWrite(statement);
  const run = runs.start(runId);
  const limit = statementTimeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + statementTimeoutMs;
  const deadline = Math.min(ctx.deadline, limit);
  const seconds = limit <= ctx.deadline ? Math.round((statementTimeoutMs as number) / 1_000) : undefined;
  stopsWith(run, ctx.signal, deadline);
  const input: LaneInput = { client, sessions, run, statement, page, deadline, budgetFor, pace };
  const told = (error: unknown): unknown => (error instanceof StoppedRun ? toldOf(run, error.ending, seconds) : error);
  const lane =
    statement.lane === "query"
      ? runQuery(input)
      : statement.lane === "write"
        ? runWrite(input)
        : runSchemaChange(input, databaseName);
  // Where the wait behind a stop is over first, the lane goes on behind the answer.
  const first = await Promise.race([
    lane.then(
      (answer) => ({ answer }),
      (error: unknown) => ({ error }),
    ),
    run.settled.then((ending) => (ending.isLate ? { ending } : new Promise<never>(() => undefined))),
  ]);
  if ("ending" in first) throw toldOf(run, first.ending, seconds);
  if ("error" in first) throw told(first.error);
  const { results, ...rest } = first.answer;
  return {
    ...rest,
    results: results.map((source) =>
      Object.freeze({
        ...source,
        next: (limitOf: Parameters<typeof source.next>[0]) =>
          source.next(limitOf).catch((error: unknown) => {
            throw told(error);
          }),
      }),
    ),
  };
}
