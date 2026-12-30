/**
 * One run of the editor's text: checked before anything is sent, started, waited for and read. What ends a run early
 * waits a bounded time for the job's own end, so what the user is told of it is what Dremio says of it. A job that was
 * stopped may have made its change all the same, which was seen on 26.0.5, so a stopped write is told with that.
 */
import type { CallContext, ExecuteAnswer, PageBound, ResultSource, Warning } from "@libredb/provider-sdk/calls";
import type { Client } from "./client";
import { asSentence, DremioError, refusedBeforeSend } from "./errors";
import { refuseWrite } from "./read-only";
import { oneStatement, piecesOf } from "./reading";
import { failedStatement, quoted } from "./refusals";
import { readResult } from "./results";
import type { Run, Runs, StopCause } from "./runs";
import { type Ending, runToEnd, UNANSWERED_START } from "./statement";
import { shapeOf, type StatementShape } from "./statement-shape";
import { pause } from "./wait";

/** The longest statement that is sent, in bytes of UTF-8. */
const STATEMENT_MAX_BYTES = 1_048_576;
/** What a caller's signal ended a run for: Studio gives a time that ran out this name, and a cancel another. */
const causeOf = ({ reason }: AbortSignal): StopCause =>
  reason instanceof Error && reason.name === "TimeoutError" ? "time" : "caller";

export interface StatementSession {
  readonly client: Client;
  readonly runs: Runs;
  readonly readOnly: boolean;
  /** The server's version, which says which functions it has (read-functions.ts). */
  readonly version: string | undefined;
  readonly context: readonly string[] | undefined;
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
const TOO_LONG = "The statement is longer than 1 MiB, the most this package sends. Nothing was sent.";
const NOT_TEXT = "The statement holds a NUL or half of a character, which cannot be sent. Nothing was sent.";
const SEVERAL =
  "The text holds more than one statement, and Dremio takes one and runs none of several. Run each by itself. Nothing was sent.";
const NO_OFFSET =
  "A result is read from its first row alone. Write LIMIT and OFFSET into the statement. Nothing was sent.";
const NO_SESSION =
  "Each statement runs by itself here: this one has no effect on the next. Set Context on the connection, or write full paths. For a branch write AT BRANCH behind the table.";
const STOPPED = "Dremio stopped the statement.";
const MAY_BE_MADE = "A change can have been made all the same. Look at the table before you run it again.";
const ENDED_BEFORE = "The statement had already ended when the stop arrived.";
const WRITE_STAYS = "What it wrote stays.";
const NOT_READ_IN_TIME = "The statement had ended; its rows were not read within";
const REST_NOT_READ = "The statement had ended; the rest of its rows was not read.";
const WAS_DONE = "Dremio completed the statement, so what it wrote stays. Its answer could not be read:";

/** What made a run give its statement up where the user did not. */
interface GivenUp {
  readonly kind: DremioError["kind"];
  readonly sentence: string;
}

/** The time a statement had, as the end of a sentence; `seconds` is the connection's own, where that is what ran out. */
const itsTime = (seconds: number | undefined): string =>
  seconds === undefined
    ? "its time."
    : `the connection's query timeout of ${seconds} s. Raise Query Timeout (ms) on the connection to allow longer ones.`;

function givenUp(run: Run, seconds: number | undefined, failure: unknown): GivenUp | undefined {
  if (run.cause === "time") {
    return { kind: "timeout", sentence: `The statement did not end within ${itsTime(seconds)}` };
  }
  if (failure === undefined) return undefined;
  const words = asSentence((failure as Error).message);
  if (failure instanceof DremioError && failure.facts.passing !== true) return { kind: failure.kind, sentence: words };
  return { kind: "connection", sentence: `The connection to Dremio was lost while the statement ran. ${words}` };
}

/** The failure of a run whose statement Dremio did not say to be over. */
function unconfirmed({ id }: Run, why: GivenUp | undefined): DremioError {
  const before = why === undefined ? "" : `${why.sentence} `;
  if (id === undefined) return new DremioError(why?.kind ?? "connection", `${before}${UNANSWERED_START}`);
  const words = `Dremio has not confirmed the stop. The statement may still run. Its job is ${id}.`;
  return new DremioError(why?.kind ?? "query", `${before}${words}`);
}

/** Resolves when `signal` fires, or with `over`. */
const fired = (signal: AbortSignal, over: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true, signal: over });
    over.addEventListener("abort", () => resolve(), { once: true });
  });

/** The end of the statement, or undefined where it was stopped and no end was known for `endMs`. */
async function endOf(run: Run, statement: Promise<Ending>, endMs: number): Promise<Ending | undefined> {
  const over = new AbortController();
  const givesUp = async (): Promise<undefined> => {
    await fired(run.stopping, over.signal);
    await pause(endMs, over.signal);
  };
  try {
    return await Promise.race([statement, givesUp()]);
  } finally {
    over.abort();
  }
}

interface EndInput {
  readonly run: Run;
  readonly ending: Ending | undefined;
  /** The text that was sent. */
  readonly statement: string;
  readonly shape: StatementShape;
  readonly secretForms: readonly string[];
  readonly seconds: number | undefined;
}

/** The job of a statement that Dremio completed; every other end is thrown as what it means. */
function succeeded({ run, ending, statement, shape, secretForms, seconds }: EndInput): {
  readonly id: string;
  /** Whether a stop arrived behind its end. */
  readonly late: boolean;
} {
  const why = givenUp(run, seconds, ending !== undefined && "failure" in ending ? ending.failure : undefined);
  if (ending === undefined || ending.kind === "unconfirmed") throw unconfirmed(run, why);
  if (ending.kind === "never-sent") {
    if (run.cause === "time") {
      throw new DremioError("timeout", "No time was left to send the statement. Nothing was run.");
    }
    throw new DremioError("cancelled", "The statement was cancelled before it was sent. Nothing was run.");
  }
  const { id, execution, stopped } = ending;
  if (execution.state === "FAILED") throw failedStatement(execution.errorMessage, statement, secretForms);
  if (execution.state === "CANCELED") {
    const { cancellationReason: reason } = execution;
    const said = !stopped && typeof reason === "string" && reason.trim() !== "";
    const words = [
      why?.sentence,
      STOPPED,
      said ? asSentence(quoted(reason.trim(), secretForms)) : undefined,
      shape.isRead ? undefined : MAY_BE_MADE,
    ];
    const kind = why?.kind ?? (stopped ? "cancelled" : "query");
    throw new DremioError(kind, words.filter((each) => each !== undefined).join(" "));
  }
  if (run.cause === "time") {
    throw new DremioError("timeout", `${why?.sentence} ${ENDED_BEFORE}${shape.isRead ? "" : ` ${WRITE_STAYS}`}`);
  }
  // A cancel that came too late changes nothing: the statement is over, so its rows are shown.
  return { id, late: run.cause !== undefined };
}

/** Stops the run when the caller goes or its time is over; the answer lets go of both. */
function endsWith(run: Run, signal: AbortSignal, deadline: number): () => void {
  const over = new AbortController();
  const stop = (): void => run.stop(causeOf(signal));
  if (signal.aborted) stop();
  signal.addEventListener("abort", stop, { once: true, signal: over.signal });
  const left = Math.min(Math.max(0, deadline - Date.now()), 2_147_483_647);
  const timer = setTimeout(() => run.stop("time"), left);
  return () => {
    clearTimeout(timer);
    over.abort();
  };
}

/**
 * Whether the time `deadline` is what ended the reading of rows with `error`. What stopped the reading says so itself,
 * and a request that ran out of time without a stop did so by that time or by its own bound, which is shorter.
 */
function ranOut(error: unknown, run: Run, signal: AbortSignal, deadline: number): boolean {
  const cause = run.readingCause ?? (signal.aborted ? causeOf(signal) : undefined);
  if (cause !== undefined) return cause === "time";
  // A timer can fire a little before the time it was set for.
  return error instanceof DremioError && error.kind === "timeout" && Date.now() >= deadline - 50;
}

/**
 * `error`, met while the answer of a completed statement was read; behind a write it says that the write was made.
 * `time` says which time ended the reading, where one did.
 */
function behindEnd(error: unknown, { isRead }: StatementShape, time: string | undefined): unknown {
  if (!(error instanceof DremioError)) return error;
  if (time !== undefined && (error.kind === "cancelled" || error.kind === "timeout")) {
    return new DremioError("timeout", `${NOT_READ_IN_TIME} ${time}${isRead ? "" : ` ${WRITE_STAYS}`}`);
  }
  if (error.kind === "cancelled") {
    return new DremioError("cancelled", isRead ? REST_NOT_READ : `${REST_NOT_READ} ${WRITE_STAYS}`);
  }
  return isRead ? error : new DremioError(error.kind, `${WAS_DONE} ${error.message}`, error.facts);
}

/** The text that is sent and what its first words say, or why it is not sent. */
function checked({ session, statement, page }: RunInput): { readonly text: string; readonly shape: StatementShape } {
  if (!("unlimited" in page) && page.offset !== 0) throw new DremioError("offset-unsupported", NO_OFFSET);
  if (Buffer.byteLength(statement, "utf8") > STATEMENT_MAX_BYTES) throw refusedBeforeSend(TOO_LONG);
  if (statement.includes("\0") || !statement.isWellFormed()) throw refusedBeforeSend(NOT_TEXT);
  const pieces = piecesOf(statement);
  const { text, isSeveral, isEmpty } = oneStatement(statement, pieces);
  if (isSeveral) throw refusedBeforeSend(SEVERAL);
  if (isEmpty) throw refusedBeforeSend(EMPTY);
  if (session.readOnly) {
    const refused = refuseWrite(statement, session.version);
    if (refused !== undefined) throw refusedBeforeSend(refused);
  }
  return { text, shape: shapeOf(statement, pieces) };
}

export async function runStatement(input: RunInput): Promise<RunAnswer> {
  const { session, page, runId, ctx } = input;
  const { client, runs, context, statementTimeoutMs } = session;
  const { text, shape } = checked(input);
  const run = runs.start(runId);
  const own = statementTimeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + statementTimeoutMs;
  const deadline = Math.min(ctx.deadline, own);
  const letGo = endsWith(run, ctx.signal, deadline);
  let source: ResultSource | undefined;
  try {
    const running = run.follow(
      runToEnd({
        client,
        start: { sql: text, ...(context === undefined ? {} : { context }) },
        startBy: deadline + runs.times.endMs,
        stop: run.stopping,
        pausesMs: runs.times.pollPausesMs,
        named: (id) => {
          run.id = id;
        },
      }),
    );
    const seconds = own <= ctx.deadline ? Math.round((statementTimeoutMs as number) / 1_000) : undefined;
    const ending = await endOf(run, running, runs.times.endMs);
    const { id, late } = succeeded({
      run,
      ending,
      statement: text,
      shape,
      secretForms: client.secretForms(),
      seconds,
    });
    const bounds = { signal: AbortSignal.any([ctx.signal, run.reading]), deadline: ctx.deadline };
    const result = await readResult({
      send: (request) => client.send(request, bounds),
      id,
      page,
      isQuery: shape.isQuery,
      closed: () => run.end(),
    }).catch((error: unknown) => {
      throw behindEnd(error, shape, ranOut(error, run, ctx.signal, deadline) ? itsTime(seconds) : undefined);
    });
    const { source: rows } = result;
    source = Object.freeze({
      ...rows,
      next: (limit: Parameters<ResultSource["next"]>[0]) =>
        rows.next(limit).catch((error: unknown) => {
          throw behindEnd(error, shape, ranOut(error, run, ctx.signal, ctx.deadline) ? itsTime(undefined) : undefined);
        }),
    });
    const warnings: Warning[] = [...result.warnings];
    if (shape.isForSession) warnings.push({ message: NO_SESSION, severity: "warning" });
    if (late) {
      const message = shape.isRead ? ENDED_BEFORE : `${ENDED_BEFORE} ${WRITE_STAYS}`;
      warnings.push({ message, severity: "warning" });
    }
    return { results: [source], warnings, pageApplied: !("unlimited" in page) };
  } finally {
    letGo();
    // A result still being read holds the run's name until it is closed.
    if (source === undefined) run.end();
  }
}
