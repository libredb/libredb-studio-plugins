/**
 * One run of the editor's text: checked before anything is sent, started, waited for and read. What ends a run early
 * waits a bounded time for the statement's own end, so what the user is told of it is what Databricks says of it.
 */
import type { CallContext, ExecuteAnswer, PageBound, ResultSource, Warning } from "@libredb/provider-sdk/calls";
import type { Client, JsonObject } from "./client";
import { asSentence, DatabricksError, refusedBeforeSend } from "./errors";
import { refuseWrite } from "./read-only";
import { withoutTerminator } from "./reading";
import { failedStatement, quoted } from "./refusals";
import { readResult } from "./results";
import { END_WAIT_MS, type Run, type Runs } from "./runs";
import { type Ending, type Execution, runToEnd, UNANSWERED_START } from "./statement";
import { shapeOf } from "./statement-shape";
import { pause } from "./wait";

/** The longest statement that is sent, in bytes of UTF-8: a quarter of what Databricks takes. */
const STATEMENT_MAX_BYTES = 4 * 1_048_576;

export interface StatementSession {
  readonly client: Client;
  readonly runs: Runs;
  readonly readOnly: boolean;
  /** Whether the package asks for its tokens itself, so that a read-only statement carries one for reads alone. */
  readonly isPrincipal: boolean;
  readonly warehouseId: string;
  readonly catalog: string | undefined;
  readonly schema: string | undefined;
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
const TOO_LONG = "The statement is longer than 4 MiB, the most this package sends. Nothing was sent.";
const BLOCK =
  "A BEGIN ... END block cannot be run from this editor yet, because the text is cut at each ;. Run it in Databricks' own editor. Nothing was sent.";
const NO_OFFSET =
  "A result is read from its first row alone. Write LIMIT and OFFSET into the statement. Nothing was sent.";
const NO_SESSION =
  "Each statement runs by itself here: this one has no effect on the next. Set Catalog and Schema on the connection, or write names with three parts.";
const CUT = "Databricks cut this result short.";
const ENDED_BEFORE = "The statement had already ended when the stop arrived. What it wrote stays.";
const STARTING = "The warehouse may still have been starting. Raise Query Timeout (ms) on the connection.";
const GOES_ON = "The warehouse goes on until it stops by itself.";

/** What made a run give its statement up, or undefined where the user did. */
interface GivenUp {
  readonly kind: DatabricksError["kind"];
  readonly sentence: string;
}

function givenUp(run: Run, seconds: number | undefined, failure?: unknown): GivenUp | undefined {
  if (run.cause === "time") {
    const ended =
      seconds === undefined
        ? "The statement did not end within its time."
        : `The statement did not end within the connection's query timeout of ${seconds} s.`;
    const raise = seconds === undefined ? "" : " Raise Query Timeout (ms) on the connection to allow longer ones.";
    return { kind: "timeout", sentence: run.pending ? `${ended} ${STARTING}` : `${ended}${raise}` };
  }
  if (failure === undefined) return undefined;
  const words = asSentence((failure as Error).message);
  if (failure instanceof DatabricksError && failure.facts.passing !== true) {
    return { kind: failure.kind, sentence: words };
  }
  return { kind: "connection", sentence: `The connection to Databricks was lost while the statement ran. ${words}` };
}

/** The failure of a run whose statement Databricks did not say to be over. */
function unconfirmed(
  run: Run,
  ending: Extract<Ending, { kind: "unconfirmed" }> | undefined,
  why: GivenUp | undefined,
): DatabricksError {
  const { id } = run;
  if (id === undefined) {
    return new DatabricksError(
      why?.kind ?? "connection",
      why === undefined ? UNANSWERED_START : `${why.sentence} ${UNANSWERED_START}`,
    );
  }
  const said =
    ending?.stop === "refused"
      ? "Databricks refused to stop the statement with this token, so it goes on and is billed."
      : ending?.unread !== true
        ? "Databricks has not confirmed the stop. The statement may still run and be billed."
        : ending.stop === "taken"
          ? "Databricks took the stop, and this token may not read what became of the statement."
          : "Databricks has not answered the stop, so the statement may still run and be billed.";
  const words = `${said} Its id is ${id}.`;
  return new DatabricksError(why?.kind ?? "query", why === undefined ? words : `${why.sentence} ${words}`);
}

function startOf(session: StatementSession, statement: string, page: PageBound): JsonObject {
  const { warehouseId, catalog, schema } = session;
  return {
    statement,
    warehouse_id: warehouseId,
    ...(catalog === undefined ? {} : { catalog }),
    ...(schema === undefined ? {} : { schema }),
    disposition: "INLINE",
    format: "JSON_ARRAY",
    wait_timeout: "0s",
    on_wait_timeout: "CONTINUE",
    // Studio counts the row that tells it whether the result goes on into the page.
    ...("unlimited" in page ? {} : { row_limit: page.limit }),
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

/** A statement somebody else ended: a limit of the warehouse, or a user of Databricks' own pages. */
function endedElsewhere({ message }: Execution, secretForms: readonly string[]): DatabricksError {
  const words = message === undefined ? "" : ` ${asSentence(quoted(message, secretForms))}`;
  return new DatabricksError("query", `Databricks stopped the statement.${words}`);
}

interface EndInput {
  readonly run: Run;
  readonly ending: Ending | undefined;
  readonly statement: string;
  readonly session: StatementSession;
  readonly seconds: number | undefined;
}

/** What a statement that succeeded answered; every other end is thrown as what it means. */
function succeeded({ run, ending, statement, session, seconds }: EndInput): {
  readonly id: string;
  readonly body: JsonObject;
  /** Whether a stop arrived behind its end. */
  readonly late: boolean;
} {
  const { client, readOnly, isPrincipal } = session;
  const why = givenUp(run, seconds, ending !== undefined && "failure" in ending ? ending.failure : undefined);
  if (ending === undefined) throw unconfirmed(run, undefined, why);
  if (ending.kind === "never-sent") {
    if (run.cause === "time") {
      throw new DatabricksError("timeout", "No time was left to send the statement. Nothing was started.");
    }
    throw new DatabricksError("cancelled", "The statement was cancelled before it was sent. Nothing was started.");
  }
  if (ending.kind === "unconfirmed") throw unconfirmed(run, ending, why);
  const { id, execution, stopped } = ending;
  const secretForms = client.secretForms();
  if (execution.state === "FAILED") {
    throw failedStatement(execution, { statement, secretForms, readOnlyPrincipal: readOnly && isPrincipal });
  }
  if (execution.state === "CANCELED") {
    if (!stopped) throw endedElsewhere(execution, secretForms);
    const said = why === undefined ? "The statement was cancelled." : `${why.sentence} The statement was stopped.`;
    throw new DatabricksError(why?.kind ?? "cancelled", `${said} ${GOES_ON}`);
  }
  if (run.cause === "time") throw new DatabricksError("timeout", `${why?.sentence} ${ENDED_BEFORE}`);
  // Databricks closes a statement once its last rows were handed out, and these stand in the same answer.
  if (execution.state === "CLOSED" && execution.body.manifest === undefined) {
    throw new DatabricksError("query", "Databricks no longer holds the result of this statement.");
  }
  // A cancel that came too late changes nothing: the statement is over, so its rows are shown.
  return { id, body: execution.body, late: stopped && run.cause !== undefined };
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

/** Whether Databricks left out rows that the page did not. */
function isCut({ manifest }: JsonObject, page: PageBound): boolean {
  const { truncated, total_row_count: rows } = (manifest ?? {}) as JsonObject;
  return truncated === true && ("unlimited" in page || rows !== page.limit);
}

export async function runStatement({ session, statement, page, runId, ctx }: RunInput): Promise<RunAnswer> {
  const { client, runs, readOnly, statementTimeoutMs } = session;
  if (!("unlimited" in page) && page.offset !== 0) throw new DatabricksError("offset-unsupported", NO_OFFSET);
  if (statement.trim() === "") throw refusedBeforeSend(EMPTY);
  if (Buffer.byteLength(statement, "utf8") > STATEMENT_MAX_BYTES) throw refusedBeforeSend(TOO_LONG);
  const shape = shapeOf(statement);
  if (shape.isBlock) throw refusedBeforeSend(BLOCK);
  if (readOnly) {
    const refused = refuseWrite(statement);
    if (refused !== undefined) throw refusedBeforeSend(refused);
  }
  const text = withoutTerminator(statement);
  const run = runs.start(runId);
  const own = statementTimeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + statementTimeoutMs;
  const letGo = endsWith(run, ctx.signal, Math.min(ctx.deadline, own));
  let source: ResultSource | undefined;
  try {
    const running = run.follow(
      runToEnd({
        client,
        start: startOf(session, text, page),
        stop: run.stopping,
        named: (id) => {
          run.id = id;
        },
        seen: (state) => {
          run.pending = state === "PENDING";
        },
      }),
    );
    const seconds = own <= ctx.deadline ? Math.round((statementTimeoutMs as number) / 1_000) : undefined;
    const ending = await endOf(run, running);
    const { id, body, late } = succeeded({ run, ending, statement: text, session, seconds });
    const bounds = { signal: AbortSignal.any([ctx.signal, run.reading]), deadline: ctx.deadline };
    source = readResult({
      send: (request) =>
        client.send(request, bounds).catch((error: unknown) => {
          if (!(error instanceof DatabricksError) || error.kind !== "cancelled") throw error;
          throw new DatabricksError("cancelled", "The statement had ended; the rest of its rows was not read.");
        }),
      id,
      body,
      page,
      changesRows: shape.changesRows,
      closed: () => run.end(),
    });
    const warnings: Warning[] = [];
    if (shape.isForSession) warnings.push({ message: NO_SESSION, severity: "warning" });
    if (late) warnings.push({ message: ENDED_BEFORE, severity: "warning" });
    if (isCut(body, page)) warnings.push({ message: CUT, severity: "warning" });
    return { results: [source], warnings, pageApplied: !("unlimited" in page) };
  } finally {
    letGo();
    // A result still being read holds the run's name until it is closed.
    if (source === undefined) run.end();
  }
}
