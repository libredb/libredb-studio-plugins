/**
 * One statement as Databricks runs it: started once, asked after until it is over, and stopped by its own id. It goes
 * on whoever still waits for it: a start that is out is waited for even when the user has cancelled, since only its
 * answer names what has to be stopped. Each of its waits is bounded, so it always ends (execute.ts says what its end
 * means).
 *
 * The API has no key that makes a start that is sent twice one statement, so one whose answer was lost is not sent
 * again. A stop is only received by the answer to it and can fail in silence, so the state is asked for behind it.
 */
import type { Client, JsonObject } from "./client";
import { DatabricksError, isPassing } from "./errors";
import { notDatabricks, quoted, THROTTLED_CODE } from "./refusals";
import { pause } from "./wait";

/** The first pauses between two questions after a statement; the later ones are a second, and two after a minute. */
const FIRST_PAUSES_MS: readonly number[] = Object.freeze([100, 200, 400, 800]);
/** How many questions in a row may go without an answer before the statement is given up and stopped. */
const MAX_LOST_POLLS = 5;
/** How long the start may take, its repeats after a throttled one included, and how long one question. */
const START_MS = 30_000;
/** How long a stop and the questions after it go on. */
const STOP_MS = 15_000;
const STOP_PAUSE_MS = 250;

/** The form of a statement's id. */
const STATEMENT_ID = /^[A-Za-z0-9-]{1,128}$/;

export const UNANSWERED_START =
  "Databricks has not answered the start, so the statement may be running and billed. Look at Query History in Databricks.";
const UNKNOWN_STATE = "Databricks answered a state this package does not know.";

/** What Databricks says of a statement, its texts bounded and without a credential. */
export interface Execution {
  readonly state: string;
  readonly errorCode: string | undefined;
  readonly message: string | undefined;
  readonly sqlState: string | undefined;
  /** The whole answer, which holds the first rows of a statement that succeeded. */
  readonly body: JsonObject;
}

/** What became of a stop: the server took it, refused it, or did not answer it. */
export type StopAnswer = "taken" | "refused" | "unanswered";

export type Outcome =
  /** The start was stopped before it was sent, so there is nothing to stop. */
  | { readonly kind: "never-sent" }
  /** The statement is over; `stopped` where this run asked for that. */
  | { readonly kind: "over"; readonly id: string; readonly execution: Execution; readonly stopped: boolean }
  /** The statement may still run; `unread` where this token may not read its state. */
  | { readonly kind: "unconfirmed"; readonly id: string; readonly stop: StopAnswer; readonly unread: boolean };

/** An end, with what made the run give the statement up where that was not the user. */
export type Ending = Outcome & { readonly failure?: unknown };

const RUNNING: ReadonlySet<string> = new Set(["PENDING", "RUNNING"]);
const OVER: ReadonlySet<string> = new Set(["SUCCEEDED", "FAILED", "CANCELED", "CLOSED"]);

const objectOf = (value: unknown): JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};
const textOf = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

function executionOf(body: JsonObject, secretForms: readonly string[]): Execution {
  const { state, error, sql_state } = objectOf(body.status);
  if (typeof state !== "string") throw notDatabricks();
  const { error_code, message } = objectOf(error);
  const code = textOf(error_code);
  return {
    state,
    errorCode: code === undefined ? undefined : quoted(code, secretForms),
    // Read for a sentence where it is made into one, which looks for the credentials then.
    message: textOf(message),
    sqlState: textOf(sql_state),
    body,
  };
}

interface StatementInput {
  readonly client: Client;
  /** The body of the start. */
  readonly start: JsonObject;
  /** Ends the statement. */
  readonly stop: AbortSignal;
  /** Told the id as soon as the server named it. */
  readonly named: (id: string) => void;
  /** Told each state that is no end. */
  readonly seen: (state: string) => void;
}

/** A signal that never fires, for the requests that have to be answered whatever the user does. */
const always = (): AbortSignal => new AbortController().signal;

/** Whether `error` refuses what the token may do, or the token itself. */
function isRefusal(error: unknown): boolean {
  return error instanceof DatabricksError && (error.kind === "permission" || error.kind === "authentication");
}

/** The id of the started statement, or undefined where it was stopped before it was sent. */
async function started({ client, start, stop }: StatementInput): Promise<string | undefined> {
  try {
    const { body } = await client.send(
      { operation: "start", body: start },
      { signal: always(), deadline: Date.now() + START_MS, untilSent: stop },
    );
    const { statement_id: id } = body;
    if (typeof id === "string" && STATEMENT_ID.test(id)) return id;
    throw notDatabricks();
  } catch (error) {
    if (!(error instanceof DatabricksError)) throw error;
    // An answer that says itself that a statement may have been started has the server's reason in it.
    if (error.facts.unsettled === true && error.facts.status === undefined) {
      throw new DatabricksError("connection", UNANSWERED_START);
    }
    if (stop.aborted && error.kind === "cancelled") return undefined;
    throw error;
  }
}

async function asked({ client }: StatementInput, id: string, signal: AbortSignal, deadline: number) {
  const { body } = await client.send({ operation: "status", parts: [id] }, { signal, deadline });
  return executionOf(body, client.secretForms());
}

/**
 * Stops the statement `id` and asks after it until it is over; what fails on the way leaves the end unconfirmed.
 * `unread` says that its state could not be read before: the stop then carries the token that started the statement,
 * once, and its answer is all there is to say.
 */
async function stopped(input: StatementInput, id: string, unread: boolean): Promise<Outcome> {
  const { client } = input;
  const [signal, deadline] = [always(), Date.now() + STOP_MS];
  /** Whether a stop may have arrived, so that the end it finds may be its own. */
  let tried = false;
  const sendStop = async (asStarter: boolean): Promise<StopAnswer> => {
    try {
      await client.send({ operation: "cancel", parts: [id], asStarter }, { signal, deadline });
      tried = true;
      return "taken";
    } catch (error) {
      tried ||= error instanceof DatabricksError && error.facts.unsettled === true;
      return isRefusal(error) ? "refused" : "unanswered";
    }
  };
  if (unread) return { kind: "unconfirmed", id, stop: await sendStop(true), unread };
  let stop: StopAnswer = "unanswered";
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- one stop at a time, sent again only where it was not answered.
    if (stop === "unanswered") stop = await sendStop(false);
    try {
      // oxlint-disable-next-line no-await-in-loop -- the state is asked for after the stop it answers.
      const execution = await asked(input, id, signal, deadline);
      if (OVER.has(execution.state)) return { kind: "over", id, execution, stopped: tried };
    } catch (error) {
      if (isRefusal(error)) {
        // oxlint-disable-next-line no-await-in-loop -- the last request of this stop.
        return { kind: "unconfirmed", id, stop: stop === "taken" ? stop : await sendStop(true), unread: true };
      }
      // The next question may be answered; where the server holds no such statement, none will be.
      if (error instanceof DatabricksError && error.facts.status === 404) break;
    }
    if (stop === "refused") break;
    // oxlint-disable-next-line no-await-in-loop -- the pause between two questions.
    await pause(STOP_PAUSE_MS);
  }
  return { kind: "unconfirmed", id, stop, unread: false };
}

/** How long to wait before the question number `nth`, `ms` after the statement was started. */
function pollPause(nth: number, ms: number): number {
  return FIRST_PAUSES_MS[nth] ?? (ms < 60_000 ? 1_000 : 2_000);
}

/** Runs one statement to its end, or to the end of its stop. */
export async function runToEnd(input: StatementInput): Promise<Ending> {
  const { stop } = input;
  const id = await started(input);
  if (id === undefined) return { kind: "never-sent" };
  input.named(id);
  const since = Date.now();
  let lost = 0;
  let failure: unknown;
  for (let nth = 0; failure === undefined; nth += 1) {
    // oxlint-disable-next-line no-await-in-loop -- the pause between two questions, which a stop cuts short.
    await pause(pollPause(nth, Date.now() - since), stop);
    if (stop.aborted) break;
    try {
      // oxlint-disable-next-line no-await-in-loop -- one question after the other.
      const execution = await asked(input, id, stop, Date.now() + START_MS);
      if (OVER.has(execution.state)) return { kind: "over", id, execution, stopped: false };
      input.seen(execution.state);
      if (!RUNNING.has(execution.state)) failure = new DatabricksError("query", UNKNOWN_STATE);
      lost = 0;
    } catch (error) {
      if (stop.aborted) break;
      // Only a statement that is over answers with rows, so one whose answer is too large needs no stop.
      if (error instanceof DatabricksError && error.kind === "byte-budget-refusal") throw error;
      lost += 1;
      // A statement is not lost with one answer; a refusal that would only be repeated ends the watch at once.
      const again = isPassing(error) || (error instanceof DatabricksError && error.facts.code === THROTTLED_CODE);
      if (!again || lost === MAX_LOST_POLLS) failure = error;
    }
  }
  return { ...(await stopped(input, id, isRefusal(failure))), ...(failure === undefined ? {} : { failure }) };
}
