/**
 * One run of the editor's text: checked before anything is sent, started, waited for and read. What ends a run early
 * waits a bounded time for the statement's own end, so what the user is told of it is what Athena says of it.
 */
import type { CallContext, ExecuteAnswer, PageBound, ResultSource, Warning } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import type { Client, JsonObject } from "./client";
import { asSentence, AthenaError, refusedBeforeSend } from "./errors";
import { DEFAULT_CATALOG } from "./objects";
import { refuseWrite } from "./read-only";
import { withoutTerminator } from "./reading";
import { readResult } from "./results";
import { END_WAIT_MS, type Run, type Runs } from "./runs";
import { type Ending, type Execution, runToEnd } from "./statement";
import { pause } from "./wait";
import { anotherEngine, isSqlEngine, readWorkgroup, usesTypedLocation, type Workgroup } from "./workgroup";

/** The longest statement Athena takes, in bytes of UTF-8. */
const STATEMENT_MAX_BYTES = 262_144;

export interface StatementSession {
  readonly client: Client;
  readonly runs: Runs;
  readonly readOnly: boolean;
  readonly workgroup: Workgroup;
  readonly outputLocation: string | undefined;
  readonly database: string | undefined;
  readonly secretForms: readonly string[];
  readonly statementTimeoutMs: number | undefined;
}

export interface RunInput {
  readonly session: StatementSession;
  readonly statement: string;
  readonly page: PageBound;
  readonly runId: string | undefined;
  readonly ctx: Pick<CallContext, "signal" | "deadline">;
}

/** What a run answers beside its time. */
type RunAnswer = Omit<ExecuteAnswer, "executionTimeMs">;

const EMPTY = "The statement is empty. Nothing was sent.";
const TOO_LONG = `The statement is longer than ${STATEMENT_MAX_BYTES.toLocaleString("en-US")} bytes, the most Athena takes. Nothing was sent.`;
const NO_OFFSET =
  "Athena reads a result from its first row alone, since another page would be a second statement, billed as the first. Nothing was sent.";
const LOOK = "Look at the workgroup's recent queries in Athena before you send it again.";

/** What a statement read, as a sentence behind another; empty where Athena did not say. */
function scannedSaid({ scanned }: Execution): string {
  return scanned === undefined
    ? ""
    : ` It had scanned ${formatBytes(scanned)}, which is billed unless the workgroup has reserved capacity.`;
}

/** Kinds of failure the reference groups by number: what the key may not do, a time that ran out, the results' place. */
const NOT_ALLOWED: ReadonlySet<number> = new Set([1500, 1501]);
const OUT_OF_TIME: ReadonlySet<number> = new Set([206, 210]);
const RESULT_PLACE: ReadonlySet<number> = new Set([401, 402, 1306]);
const ENDED_BY_USER: ReadonlySet<number> = new Set([1011, 1014]);

/** Where `words` place a fault in `statement`, as Trino writes it: a line and a character in it, both from 1. */
function positionIn(statement: string, words: string): number | undefined {
  const [, line, column] = /^(?:[A-Z_]{1,64}: )?line (\d{1,6}):(\d{1,6}): /.exec(words) ?? [];
  if (line === undefined) return undefined;
  let start = 0;
  for (let left = Number(line) - 1; left > 0; left -= 1) {
    start = statement.indexOf("\n", start) + 1;
    if (start === 0) return undefined;
  }
  const position = start + Number(column);
  return position >= 1 && position <= statement.length ? position : undefined;
}

/** A statement somebody else ended: a limit of the workgroup, or a user of Athena's console. */
function endedElsewhere(execution: Execution): AthenaError {
  const why = execution.error.message ?? execution.reason ?? "it states no reason";
  return new AthenaError("query", `Athena stopped the statement: ${asSentence(why)}${scannedSaid(execution)}`);
}

function failed(statement: string, execution: Execution): AthenaError {
  const { type = 0, message } = execution.error;
  if (ENDED_BY_USER.has(type)) return endedElsewhere(execution);
  const words = message ?? execution.reason ?? "The statement failed, and Athena stated no reason.";
  if (NOT_ALLOWED.has(type)) {
    const check = "Check the key's rights on the data and on the query result location in S3.";
    return new AthenaError("permission", `${asSentence(words)} ${check}`);
  }
  if (OUT_OF_TIME.has(type)) return new AthenaError("timeout", words);
  if (RESULT_PLACE.has(type)) {
    return new AthenaError("query", `${asSentence(words)} Check the query result location.`);
  }
  const position = positionIn(statement, words);
  return new AthenaError("query", words, position === undefined ? {} : { position });
}

/** What made a run give its statement up, or undefined where the user did. */
interface GivenUp {
  readonly kind: AthenaError["kind"];
  readonly sentence: string;
}

function givenUp(run: Run, seconds: number | undefined, failure?: unknown): GivenUp | undefined {
  if (run.cause === "time") {
    const sentence =
      seconds === undefined
        ? "The statement did not end within its time."
        : `The statement did not end within the connection's query timeout of ${seconds} s. Raise Query Timeout (ms) on the connection to allow longer ones.`;
    return { kind: "timeout", sentence };
  }
  if (failure === undefined) return undefined;
  const words = asSentence((failure as Error).message);
  if (failure instanceof AthenaError && failure.facts.passing !== true) return { kind: failure.kind, sentence: words };
  return { kind: "connection", sentence: `The connection to Athena was lost while the statement ran. ${words}` };
}

/** The failure of a run whose statement Athena did not say to be over. */
function unconfirmed(run: Run, refused: boolean, why: GivenUp | undefined): AthenaError {
  const said =
    run.id === undefined
      ? `Athena has not answered the start of the statement, so it may be running and billed. ${LOOK}`
      : refused
        ? `This key may not stop statements (athena:StopQueryExecution), so the statement goes on and may be billed. Its id is ${run.id}.`
        : `Athena has not confirmed that the statement stopped. It may still run and be billed. Its id is ${run.id}.`;
  return new AthenaError(why?.kind ?? "query", why === undefined ? said : `${why.sentence} ${said}`);
}

/** The body of the start, which the same token makes one execution however often it is sent. */
function startOf(session: StatementSession, statement: string): JsonObject {
  const { workgroup, database, outputLocation } = session;
  return {
    QueryString: statement,
    ClientRequestToken: crypto.randomUUID(),
    QueryExecutionContext: { Catalog: DEFAULT_CATALOG, ...(database === undefined ? {} : { Database: database }) },
    WorkGroup: workgroup.name,
    ...(outputLocation !== undefined && usesTypedLocation(workgroup)
      ? { ResultConfiguration: { OutputLocation: outputLocation } }
      : {}),
  };
}

/** Resolves when `signal` fires, or with `over`. */
const fired = (signal: AbortSignal, over: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true, signal: over });
    over.addEventListener("abort", () => resolve(), { once: true });
  });

/** The end of the statement, or undefined where it was stopped and no end was known for `END_WAIT_MS`. */
async function endOf(run: Run, statement: Promise<Ending>): Promise<Ending | undefined> {
  const over = new AbortController();
  const givesUp = async (): Promise<undefined> => {
    await fired(run.stopping, over.signal);
    await pause(END_WAIT_MS, over.signal);
  };
  try {
    return await Promise.race([statement, givesUp()]);
  } finally {
    over.abort();
  }
}

/** The execution to read, where the statement succeeded; every other end is thrown as what it means. */
function succeeded(
  run: Run,
  ending: Ending | undefined,
  statement: string,
  seconds: number | undefined,
): { readonly id: string; readonly execution: Execution } {
  const why = givenUp(run, seconds, ending !== undefined && "failure" in ending ? ending.failure : undefined);
  if (ending === undefined) throw unconfirmed(run, false, why);
  if (ending.kind === "never-sent") {
    if (run.cause === "time") throw new AthenaError("timeout", "No time was left to send the statement.");
    throw new AthenaError("cancelled", "The statement was cancelled before it was sent.");
  }
  if (ending.kind === "unconfirmed") throw unconfirmed(run, ending.refused, why);
  const { id, execution, stopped } = ending;
  if (execution.state === "FAILED") throw failed(statement, execution);
  if (execution.state === "CANCELLED") {
    if (!stopped) throw endedElsewhere(execution);
    const said = why === undefined ? "The statement was cancelled." : `${why.sentence} The statement was stopped.`;
    throw new AthenaError(why?.kind ?? "cancelled", `${said}${scannedSaid(execution)}`);
  }
  // A cancel that came too late changes nothing: the statement is over, so its rows are shown.
  if (run.cause === "time") {
    throw new AthenaError(
      "timeout",
      `${why?.sentence} It ended then, and its result was not read.${scannedSaid(execution)}`,
    );
  }
  return { id, execution };
}

/** Stops the run when the caller goes or its time is over; the answer lets go of both. */
function endsWith(run: Run, signal: AbortSignal, deadline: number): () => void {
  const over = new AbortController();
  // A caller's own timer can fire a little before the time it was set for.
  const stop = (): void => run.stop(Date.now() >= deadline - 50 ? "time" : "caller");
  if (signal.aborted) stop();
  signal.addEventListener("abort", stop, { once: true, signal: over.signal });
  const timer = setTimeout(() => run.stop("time"), Math.max(0, deadline - Date.now()));
  return () => {
    clearTimeout(timer);
    over.abort();
  };
}

/** The settings of a workgroup that changed under the session are read again before the next statement. */
async function refreshed({ client, workgroup, secretForms }: StatementSession, run: Run, deadline: number) {
  if (!workgroup.stale) return;
  const send = (request: Parameters<Client["send"]>[0]) => client.send(request, { signal: run.stopping, deadline });
  workgroup.settings = await readWorkgroup(send, workgroup.name, secretForms);
  workgroup.stale = false;
}

export async function runStatement({ session, statement, page, runId, ctx }: RunInput): Promise<RunAnswer> {
  const { client, runs, readOnly, workgroup, secretForms, statementTimeoutMs } = session;
  if (!("unlimited" in page) && page.offset !== 0) throw new AthenaError("offset-unsupported", NO_OFFSET);
  if (statement.trim() === "") throw refusedBeforeSend(EMPTY);
  if (Buffer.byteLength(statement, "utf8") > STATEMENT_MAX_BYTES) throw refusedBeforeSend(TOO_LONG);
  if (readOnly) {
    const refused = refuseWrite(statement);
    if (refused !== undefined) throw refusedBeforeSend(refused);
  }
  const text = withoutTerminator(statement);
  const run = runs.start(runId);
  const own = statementTimeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + statementTimeoutMs;
  const deadline = Math.min(ctx.deadline, own);
  const letGo = endsWith(run, ctx.signal, deadline);
  let source: ResultSource | undefined;
  try {
    await refreshed(session, run, deadline);
    const named = (id: string): void => {
      run.id = id;
    };
    const start = startOf(session, text);
    const running = run.follow(runToEnd({ client, start, secretForms, stop: run.stopping, named }));
    const seconds = own <= ctx.deadline ? Math.round((statementTimeoutMs as number) / 1_000) : undefined;
    const { id, execution } = succeeded(run, await endOf(run, running), text, seconds);
    if (!isSqlEngine(execution.engine)) {
      const sentence = anotherEngine(workgroup.name, execution.engine);
      throw new AthenaError("config", `${sentence} The statement ran, and its result was not read.`);
    }
    const bounds = { signal: AbortSignal.any([ctx.signal, run.reading]), deadline: ctx.deadline };
    source = await readResult({
      send: (request) =>
        client.send(request, bounds).catch((error: unknown) => {
          if (!(error instanceof AthenaError) || error.kind !== "cancelled") throw error;
          throw new AthenaError(
            "cancelled",
            `The reading of the result was stopped. The statement had ended.${scannedSaid(execution)}`,
          );
        }),
      id,
      type: execution.type,
      page,
      closed: () => run.end(),
    });
    const { type, scanned } = execution;
    const warnings: readonly Warning[] =
      // A query says what it scanned even where that is nothing, and any other statement where it scanned something.
      scanned !== undefined && (type === "DML" || scanned > 0)
        ? [{ message: `Scanned ${scanned === 0 ? "0 bytes" : formatBytes(scanned)} in Amazon S3.`, severity: "info" }]
        : [];
    return { results: [source], warnings, pageApplied: !("unlimited" in page) };
  } catch (error) {
    // A location the workgroup took away or began to enforce is what such a failure most often means.
    if (error instanceof AthenaError && /output location/i.test(error.message)) workgroup.stale = true;
    throw error;
  } finally {
    letGo();
    // A result still being read holds the run's name until it is closed.
    if (source === undefined) run.end();
  }
}
