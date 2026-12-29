/**
 * One statement as Athena runs it: started once, asked after until it is over, and stopped by its own id. It goes on
 * whoever still waits for it: a start that is out is waited for even when the user has cancelled, since only its answer
 * names what has to be stopped. Each of its waits is bounded, so it always ends (execute.ts says what its end means).
 */
import type { Client, JsonObject } from "./client";
import { AthenaError, isPassing, isPermissionRefusal } from "./errors";
import { notAthena, quoted, THROTTLED_CODE } from "./refusals";
import { pause } from "./wait";
import { engineOf } from "./workgroup";

/** The first pauses between two questions after a statement; the later ones are a second, and two after a minute. */
const FIRST_PAUSES_MS: readonly number[] = Object.freeze([100, 200, 400, 800]);
/** How many questions in a row may go without an answer before the statement is given up and stopped. */
const MAX_LOST_POLLS = 5;
/** How long one attempt of the start may take, its repeats after a throttled one included. */
const START_MS = 30_000;
/** How long a stop and the questions after it go on. */
const STOP_MS = 15_000;
const STOP_PAUSE_MS = 250;

/** The form of an execution's id, which is only ever sent inside a body. */
const EXECUTION_ID = /^[A-Za-z0-9-]{1,128}$/;

const UNSURE =
  "The server did not answer the start of the statement, so it may be running and billed. Look at the workgroup's recent queries in Athena before you send it again.";
const UNKNOWN_STATE = "Athena answered a state this provider does not know.";

/** What Athena says of a statement, its texts bounded and without a credential. */
export interface Execution {
  readonly state: string;
  readonly reason: string | undefined;
  readonly type: string | undefined;
  readonly scanned: number | undefined;
  readonly error: { readonly type: number | undefined; readonly message: string | undefined };
  readonly engine: string | undefined;
}

export type Outcome =
  /** The start was stopped before it was sent, so there is nothing to stop. */
  | { readonly kind: "never-sent" }
  /** The statement is over; `stopped` where this run asked for that. */
  | { readonly kind: "over"; readonly id: string; readonly execution: Execution; readonly stopped: boolean }
  /** The statement may still run: `refused` where this key may not stop it. */
  | { readonly kind: "unconfirmed"; readonly id: string; readonly refused: boolean };

/** An end, with what made the run give the statement up where that was not the user. */
export type Ending = Outcome & { readonly failure?: unknown };

const RUNNING: ReadonlySet<string> = new Set(["QUEUED", "RUNNING"]);
const OVER: ReadonlySet<string> = new Set(["SUCCEEDED", "FAILED", "CANCELLED"]);

const objectOf = (value: unknown): JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};

/** The `QueryExecution` of an answer. */
function executionOf(value: unknown, secretForms: readonly string[]): Execution {
  const { Status, StatementType, Statistics, EngineVersion } = objectOf(value);
  const { State: state, StateChangeReason, AthenaError: failure } = objectOf(Status);
  if (typeof state !== "string") throw notAthena();
  const text = (given: unknown): string | undefined =>
    typeof given === "string" && given !== "" ? quoted(given, secretForms) : undefined;
  const { ErrorType, ErrorMessage } = objectOf(failure);
  const { DataScannedInBytes: scanned } = objectOf(Statistics);
  return {
    state,
    reason: text(StateChangeReason),
    type: typeof StatementType === "string" ? StatementType : undefined,
    scanned: typeof scanned === "number" && scanned >= 0 ? scanned : undefined,
    error: { type: typeof ErrorType === "number" ? ErrorType : undefined, message: text(ErrorMessage) },
    engine: engineOf(EngineVersion, secretForms),
  };
}

interface StatementInput {
  readonly client: Client;
  /** The body of the start; its token makes a start that is sent twice one execution. */
  readonly start: JsonObject;
  readonly secretForms: readonly string[];
  /** Ends the statement. */
  readonly stop: AbortSignal;
  /** Told the id as soon as the server named it. */
  readonly named: (id: string) => void;
}

/** A signal that never fires, for the requests that have to be answered whatever the user does. */
const always = (): AbortSignal => new AbortController().signal;

/** The id of the started statement, or undefined where it was stopped before it was sent. */
async function started({ client, start, stop }: StatementInput): Promise<string | undefined> {
  /** Whether a start went out whose answer nobody has, so that a later refusal does not mean that nothing runs. */
  let unsettled = false;
  for (let last = false; ; last = true) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- the second start is sent only where the first got no answer.
      const { body } = await client.send(
        { operation: "StartQueryExecution", body: start },
        { signal: always(), deadline: Date.now() + START_MS, ...(unsettled ? {} : { untilSent: stop }) },
      );
      const { QueryExecutionId: id } = body;
      if (typeof id === "string" && EXECUTION_ID.test(id)) return id;
      throw notAthena();
    } catch (error) {
      unsettled ||= error instanceof AthenaError && error.facts.unsettled === true;
      if (!unsettled && stop.aborted && error instanceof AthenaError && error.kind === "cancelled") return undefined;
      if (last || !isPassing(error)) throw unsettled ? new AthenaError("connection", UNSURE) : error;
    }
  }
}

async function asked({ client, secretForms }: StatementInput, id: string, signal: AbortSignal, deadline: number) {
  const { body } = await client.send(
    { operation: "GetQueryExecution", body: { QueryExecutionId: id } },
    { signal, deadline },
  );
  return executionOf(body.QueryExecution, secretForms);
}

/** Stops the statement `id` and asks after it until it is over; what fails on the way leaves the end unconfirmed. */
async function stopped(input: StatementInput, id: string): Promise<Outcome> {
  const signal = always();
  const deadline = Date.now() + STOP_MS;
  let [sent, refused] = [false, false];
  /** Whether a stop may have arrived, so that the end it finds may be its own. */
  let tried = false;
  while (Date.now() < deadline) {
    if (!sent && !refused) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one stop at a time, sent again only where it was not taken.
        await input.client.send(
          { operation: "StopQueryExecution", body: { QueryExecutionId: id } },
          { signal, deadline },
        );
        [sent, tried] = [true, true];
      } catch (error) {
        refused = isPermissionRefusal(error);
        tried ||= error instanceof AthenaError && error.facts.unsettled === true;
      }
    }
    try {
      // oxlint-disable-next-line no-await-in-loop -- the state is asked for after the stop it answers.
      const execution = await asked(input, id, signal, deadline);
      if (OVER.has(execution.state)) return { kind: "over", id, execution, stopped: tried };
    } catch {
      // The next question may be answered; where none is, the end stays unconfirmed, which the caller says.
    }
    if (refused) break;
    // oxlint-disable-next-line no-await-in-loop -- the pause between two questions.
    await pause(STOP_PAUSE_MS);
  }
  return { kind: "unconfirmed", id, refused };
}

/** How long to wait before the question number `nth`, `ms` after the statement was started. */
export function pollPause(nth: number, ms: number): number {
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
      if (!RUNNING.has(execution.state)) failure = new AthenaError("query", UNKNOWN_STATE);
      lost = 0;
    } catch (error) {
      if (stop.aborted) break;
      lost += 1;
      // A statement is not lost with one answer; a refusal that would only be repeated ends the watch at once.
      const again = isPassing(error) || (error instanceof AthenaError && error.facts.code === THROTTLED_CODE);
      if (!again || lost === MAX_LOST_POLLS) failure = error;
    }
  }
  return { ...(await stopped(input, id)), ...(failure === undefined ? {} : { failure }) };
}
