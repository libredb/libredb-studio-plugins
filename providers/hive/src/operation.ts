/**
 * An operation of a session, a statement or a read of the catalog: waiting for its end and fetching its rows.
 *
 * Every wait ends with the call that waits. The rows of a catalog read are bounded by the caller.
 */
import { HiveError, MalformedError } from "./errors";
import { pause } from "./pause";
import { serverFailure } from "./server-failure";
import type { Session } from "./session";
import { type ResultColumn, rowsOf } from "./columns";
import {
  type Call,
  closeOperation,
  executeStatement,
  fetchResults,
  getOperationStatus,
  type OperationAnswer,
  type OperationHandle,
  type OperationStatusAnswer,
  STATE,
  STATUS,
  succeeded,
} from "./thrift/messages";

const FIRST_WAIT_MS = 10;
const LONGEST_WAIT_MS = 1_000;
const WAIT_GROWTH = 1.5;
/** How long to wait before a fetch that found no row yet is sent again. */
const FETCH_AGAIN_MS = 100;
/** What a server may take beyond the call's own time before it stops a statement itself, in seconds. */
const SERVER_GRACE_SECONDS = 5;
/** The most rows one fetch asks for: the servers answer no more. */
export const MAX_FETCH_ROWS = 10_000;

/** The most the messages of one read of the catalog are together. */
export const MAX_CATALOG_BYTES = 64 * 1024 * 1024;

/** What one read of the catalog may still take, over every operation it starts. */
export class ReadBudget {
  private left = MAX_CATALOG_BYTES;

  take(bytes: number): void {
    this.left -= bytes;
    if (this.left >= 0) return;
    throw new HiveError(
      "query",
      "The server's answers to this read are larger than 64 MiB together, which is more than Studio reads.",
    );
  }
}

/** Sends a call that starts an operation and answers its handle. */
export async function start(
  session: Session,
  call: Call<OperationAnswer>,
  signal: AbortSignal,
  statement?: string,
): Promise<OperationHandle> {
  const { operation } = await session.ask(call, signal, statement);
  if (operation === undefined) throw new MalformedError();
  return operation;
}

/** The call that runs `statement`, which Hive and Kyuubi stop themselves soon after `deadline`. */
export function statementCall(session: Session, statement: string, deadline: number): Call<OperationAnswer> {
  const seconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1_000));
  return executeStatement(session.handle, statement, seconds + SERVER_GRACE_SECONDS);
}

/** Waits until the statement finished, and answers its last status. */
export async function finished(
  session: Session,
  operation: OperationHandle,
  statement: string,
  signal: AbortSignal,
): Promise<OperationStatusAnswer> {
  for (let wait = FIRST_WAIT_MS; ; wait = Math.min(wait * WAIT_GROWTH, LONGEST_WAIT_MS)) {
    // oxlint-disable-next-line no-await-in-loop -- each turn asks for the state after the last.
    const answer = await session.ask(getOperationStatus(operation), signal, statement);
    switch (answer.state) {
      case STATE.finished:
        // Impala says with the handle that rows follow, and Hive, which had not compiled the statement by then, here.
        return { ...answer, hasResultSet: operation.hasResultSet || answer.hasResultSet };
      case STATE.initialized:
      case STATE.running:
      case STATE.pending:
        break;
      case STATE.cancelled:
        throw new HiveError("cancelled", "The statement was cancelled on the server.");
      case STATE.closed:
        throw new HiveError("query", "The server closed the statement before it finished.");
      case STATE.timedOut:
        throw new HiveError("timeout", "The server stopped the statement at its time limit.");
      case STATE.error:
      case STATE.unknown:
        throw serverFailure(answer.failure, session.forms, statement);
      default:
        throw new MalformedError();
    }
    // oxlint-disable-next-line no-await-in-loop -- the wait between two questions.
    await pause(wait, signal);
  }
}

export interface Fetched {
  /** The next rows; none where the result has ended. */
  readonly rows: unknown[][];
  /** The size of the message they came in. */
  readonly bytes: number;
}

/**
 * The next rows of a result, at most `count`. A server's word that no more follow is not read: Hive and Kyuubi say so
 * while rows are left. A result ends with an answer that holds none.
 */
export async function fetchRows(
  session: Session,
  operation: OperationHandle,
  count: number,
  signal: AbortSignal,
  columns?: readonly ResultColumn[],
): Promise<Fetched> {
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a fetch that found no row yet is sent again.
    const { answer, bytes } = await session.exchange(fetchResults(operation, count), signal);
    if (answer.status.code !== STATUS.stillExecuting) {
      if (!succeeded(answer.status)) throw serverFailure(answer.status, session.forms);
      const rows = rowsOf(answer.rowSet, count, columns);
      if (rows.length > 0 || !answer.hasMoreRows) return { rows, bytes };
    }
    // oxlint-disable-next-line no-await-in-loop -- the wait between two fetches.
    await pause(FETCH_AGAIN_MS, signal);
  }
}

/** Closes an operation that ran to its end. What the server answers changes nothing of what was read. */
export async function close(session: Session, operation: OperationHandle, signal: AbortSignal): Promise<void> {
  await session.exchange(closeOperation(operation), signal);
}

/** The rows of a catalog read, one fetch after another. A walk that stops early closes the operation all the same. */
export async function* catalogRows(
  session: Session,
  call: Call<OperationAnswer>,
  signal: AbortSignal,
  budget: ReadBudget,
): AsyncGenerator<unknown[][]> {
  const operation = await start(session, call, signal);
  try {
    yield* fetches(session, operation, signal, budget);
  } finally {
    // A stopped call ends the whole session, and its operations with it.
    if (session.usable && !signal.aborted) await close(session, operation, signal);
  }
}

/** The rows of a statement the package wrote, as `catalogRows`. */
export async function* statementRows(
  session: Session,
  statement: string,
  deadline: number,
  signal: AbortSignal,
  budget: ReadBudget,
): AsyncGenerator<unknown[][]> {
  const operation = await start(session, statementCall(session, statement, deadline), signal);
  try {
    const { hasResultSet } = await finished(session, operation, statement, signal);
    if (hasResultSet) yield* fetches(session, operation, signal, budget);
  } finally {
    if (session.usable && !signal.aborted) await close(session, operation, signal);
  }
}

async function* fetches(
  session: Session,
  operation: OperationHandle,
  signal: AbortSignal,
  budget: ReadBudget,
): AsyncGenerator<unknown[][]> {
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one fetch follows another.
    const { rows, bytes } = await fetchRows(session, operation, MAX_FETCH_ROWS, signal);
    budget.take(bytes);
    if (rows.length === 0) return;
    yield rows;
  }
}
