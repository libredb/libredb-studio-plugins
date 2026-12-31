/**
 * One statement as Dremio runs it: started once, asked after until its job is over, and stopped by that job's id. It
 * goes on whoever still waits for it: a start that is out is waited for even when the user has cancelled, since only
 * its answer names what has to be stopped. Each of its waits is bounded, so it always ends (execute.ts says what its
 * end means).
 *
 * The API has no key that makes a start that is sent twice one job, so one whose answer was lost is not sent again. An
 * answer to a stop says that it arrived, and not that it did anything, so the state is asked for behind it.
 */
import type { JsonObject } from "./answer";
import type { Client } from "./client";
import { DremioError, isPassing, isRefusal } from "./errors";
import { JOB_ID } from "./operations";
import { notDremio } from "./refusals";
import { pause } from "./wait";

/** How many questions in a row may go without an answer before the statement is given up and stopped. */
const MAX_LOST_POLLS = 5;
/** How long one question may take. */
const POLL_MS = 30_000;
/** How long a stop and the questions after it go on. */
const STOP_MS = 15_000;
const STOP_PAUSE_MS = 250;

export const UNANSWERED_START =
  "Dremio has not answered the start, so the statement may be running or done. Look at Jobs in Dremio before you run it again.";
const UNKNOWN_STATE = "Dremio answered a state this package does not know.";

/** What Dremio says of a job. Its texts are the server's own and are made into a sentence by the reader. */
export interface Execution {
  readonly state: string;
  readonly errorMessage: unknown;
  readonly cancellationReason: unknown;
}

export type Outcome =
  /** The start was stopped before it was sent, so there is nothing to stop. */
  | { readonly kind: "never-sent" }
  /** The job is over; `stopped` where this run asked for that. */
  | { readonly kind: "over"; readonly id: string; readonly execution: Execution; readonly stopped: boolean }
  /** The job may still run. */
  | { readonly kind: "unconfirmed"; readonly id: string };

/** An end, with what made the run give the statement up where that was not the user. */
export type Ending = Outcome & { readonly failure?: unknown };

const GOES_ON: ReadonlySet<string> = new Set([
  "NOT_SUBMITTED",
  "STARTING",
  "PENDING",
  "METADATA_RETRIEVAL",
  "PLANNING",
  "QUEUED",
  "ENGINE_START",
  "EXECUTION_PLANNING",
  "RUNNING",
  "CANCELLATION_REQUESTED",
]);
const OVER: ReadonlySet<string> = new Set(["COMPLETED", "FAILED", "CANCELED"]);

interface StatementInput {
  readonly client: Client;
  /** The body of the start. */
  readonly start: JsonObject;
  /** The latest the start may be answered, in epoch milliseconds. */
  readonly startBy: number;
  /** Ends the statement. */
  readonly stop: AbortSignal;
  /** Told the id as soon as the server named it. */
  readonly named: (id: string) => void;
  /** The pauses between the first questions. */
  readonly pausesMs: readonly number[];
}

/** A signal that never fires, for the requests that have to be answered whatever the user does. */
const always = (): AbortSignal => new AbortController().signal;

/** The id of the started statement's job, or undefined where it was stopped before it was sent. */
async function started({ client, start, startBy, stop }: StatementInput): Promise<string | undefined> {
  try {
    const { body } = await client.send(
      { operation: "start", body: start },
      { signal: always(), deadline: startBy, untilSent: stop },
    );
    const { id } = body;
    if (typeof id === "string" && JOB_ID.test(id)) return id;
    throw notDremio();
  } catch (error) {
    if (!(error instanceof DremioError)) throw error;
    // An answer that says itself that the statement may have been started has its own sentence.
    if (error.facts.unsettled === true && error.facts.status === undefined) {
      throw new DremioError("connection", UNANSWERED_START);
    }
    if (stop.aborted && error.kind === "cancelled") return undefined;
    throw error;
  }
}

async function asked(
  { client }: StatementInput,
  id: string,
  signal: AbortSignal,
  deadline: number,
): Promise<Execution> {
  const { body } = await client.send({ operation: "job", parts: [id] }, { signal, deadline });
  const { jobState: state, errorMessage, cancellationReason } = body;
  if (typeof state !== "string") throw notDremio();
  return { state, errorMessage, cancellationReason };
}

/** Stops the job `id` and asks after it until it is over; what fails on the way leaves the end unconfirmed. */
async function stopped(input: StatementInput, id: string): Promise<Outcome> {
  const [signal, deadline] = [always(), Date.now() + STOP_MS];
  /** Whether a stop may have arrived, so that the end it finds may be its own. */
  let tried = false;
  let answered = false;
  const sendStop = async (): Promise<void> => {
    try {
      await input.client.send({ operation: "cancel", parts: [id] }, { signal, deadline });
      [tried, answered] = [true, true];
    } catch (error) {
      if (!(error instanceof DremioError)) throw error;
      tried ||= error.facts.unsettled === true;
      // A job that is over is not found by a stop, so its state says the rest.
      answered = error.facts.status !== undefined && error.facts.unsettled !== true && error.facts.passing !== true;
    }
  };
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- one stop at a time, sent again only where it was not answered.
    if (!answered) await sendStop();
    try {
      // oxlint-disable-next-line no-await-in-loop -- the state is asked for after the stop it answers.
      const execution = await asked(input, id, signal, deadline);
      if (OVER.has(execution.state)) return { kind: "over", id, execution, stopped: tried };
    } catch (error) {
      if (!(error instanceof DremioError)) throw error;
      // The next question may be answered, but for one that was refused or a job the server no longer holds.
      if (isRefusal(error) || error.facts.status === 404) break;
    }
    // oxlint-disable-next-line no-await-in-loop -- the pause between two questions.
    await pause(STOP_PAUSE_MS);
  }
  return { kind: "unconfirmed", id };
}

/** How long to wait before the question number `nth`, `ms` after the statement was started. */
function pollPause(pausesMs: readonly number[], nth: number, ms: number): number {
  return pausesMs[nth] ?? (ms < 60_000 ? 1_000 : 2_000);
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
    await pause(pollPause(input.pausesMs, nth, Date.now() - since), stop);
    if (stop.aborted) break;
    try {
      // oxlint-disable-next-line no-await-in-loop -- one question after the other.
      const execution = await asked(input, id, stop, Date.now() + POLL_MS);
      if (OVER.has(execution.state)) return { kind: "over", id, execution, stopped: false };
      if (!GOES_ON.has(execution.state)) failure = new DremioError("query", UNKNOWN_STATE);
      lost = 0;
    } catch (error) {
      if (stop.aborted) break;
      lost += 1;
      // A statement is not lost with one answer; a refusal that would only be repeated ends the watch at once.
      if (!isPassing(error) || lost === MAX_LOST_POLLS) failure = error;
    }
  }
  return { ...(await stopped(input, id)), ...(failure === undefined ? {} : { failure }) };
}
