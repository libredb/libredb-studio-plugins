/**
 * One statement from its text to the end of its result: sent once, waited for, its rows read as Studio asks for them,
 * and its operation closed. A statement that is stopped, by the call, by a cancel or by the end of its scope, answers
 * its caller at once and is cancelled on the server behind it, with its session. One that was not sent yet leaves the
 * session as it is.
 */
import {
  type CallContext,
  type Column,
  type ExecuteAnswer,
  type ExecuteRequest,
  readerSource,
  type ResultSource,
  type RowBatch,
  rowsSource,
} from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { columnsOf, type ResultColumn } from "./columns";
import type { HiveEngine } from "./connection-options";
import { cancelledError, stopped, toThrown, UnsentError } from "./errors";
import { close, fetchRows, finished, MAX_FETCH_ROWS, start, statementCall } from "./operation";
import { leavesSessionAsItWas } from "./read-only";
import { CLOSE_TIMEOUT_MS } from "./session";
import type { Sessions, StatementSession } from "./sessions";
import {
  closeImpalaOperation,
  getResultSetMetadata,
  type OperationHandle,
  type OperationStatusAnswer,
} from "./thrift/messages";

/** The rows the first fetch asks for, before it is known how wide they are. */
const FIRST_FETCH_ROWS = 10;
/** The size a fetch aims at. */
const FETCH_BYTES = 1024 * 1024;
const FETCH_GROWTH = 10;

/** How many rows the next fetch asks for, after one that asked for `last` and answered `rows` rows in `bytes`. */
export function nextFetchRows(last: number, rows: number, bytes: number): number {
  const fitting = Math.floor(FETCH_BYTES / (bytes / rows));
  return Math.max(1, Math.min(fitting, last * FETCH_GROWTH, MAX_FETCH_ROWS));
}

export class Run {
  private readonly stop = new AbortController();
  private readonly signal: AbortSignal;
  private held: StatementSession | undefined;
  private operation: OperationHandle | undefined;
  /** Whether nothing of the statement runs or waits on the server. */
  private complete = false;
  private answering: Promise<ExecuteAnswer> | undefined;
  private settling: Promise<void> | undefined;

  constructor(
    private readonly sessions: Sessions,
    private readonly engine: HiveEngine,
    readonly scope: string | undefined,
    private readonly ctx: CallContext,
    private readonly ended: () => void,
  ) {
    this.signal = AbortSignal.any([ctx.signal, this.stop.signal]);
  }

  /** Stops the statement, and settles once its session was given back or its end is under way. */
  async cancel(): Promise<void> {
    this.stop.abort(cancelledError());
    // While `execute` has not answered it may still be given a session, so it gives back what it has itself.
    await this.answering?.catch(() => {});
    await this.settle();
  }

  execute(text: string, page: ExecuteRequest["page"]): Promise<ExecuteAnswer> {
    this.answering = this.answer(text, page);
    return this.answering;
  }

  private async answer(text: string, page: ExecuteRequest["page"]): Promise<ExecuteAnswer> {
    const started = performance.now();
    try {
      const results = await this.results(text, page);
      return {
        results: [results],
        warnings: [],
        executionTimeMs: Math.round(performance.now() - started),
        pageApplied: !("unlimited" in page),
      };
    } catch (error) {
      if (error instanceof UnsentError && this.operation === undefined) this.complete = true;
      await this.settle();
      throw error;
    }
  }

  private async results(text: string, page: ExecuteRequest["page"]): Promise<ResultSource> {
    const { signal } = this;
    this.held = await this.sessions.forStatement(this.scope, signal);
    const { held } = this;
    const { session } = held;
    if (signal.aborted) throw stopped(signal);
    if (!leavesSessionAsItWas(text)) held.unchanged = false;
    const operation = await start(session, statementCall(session, text, this.ctx.deadline), signal, text);
    this.operation = operation;
    const status = await finished(session, operation, text, signal);
    if (!status.hasResultSet) {
      const rowCount = await this.writtenRows(held, operation, status);
      this.complete = true;
      await this.settle();
      return rowsSource([], [], rowCount);
    }
    const { schema } = await session.ask(getResultSetMetadata(operation), signal);
    return this.source(held, operation, columnsOf(schema), page);
  }

  /** The rows a statement without a result wrote, where the server says. Impala says it as the operation is closed. */
  private async writtenRows(
    { session }: StatementSession,
    operation: OperationHandle,
    status: OperationStatusAnswer,
  ): Promise<number | undefined> {
    let written = status.modifiedRows;
    if (this.engine === "impala") {
      ({ modifiedRows: written } = await session.ask(closeImpalaOperation(operation), this.signal));
      this.operation = undefined;
    }
    return written === undefined ? undefined : Number(written);
  }

  private source(
    { session }: StatementSession,
    operation: OperationHandle,
    columns: readonly ResultColumn[],
    page: ExecuteRequest["page"],
  ): ResultSource {
    const names = uniqueFieldNames(columns.map(({ name }) => name));
    let asked = FIRST_FETCH_ROWS;
    // Studio counts the row that tells it whether the result goes on into the page.
    let left = "limit" in page ? page.limit : Number.POSITIVE_INFINITY;
    const read = async (): Promise<RowBatch> => {
      if (this.signal.aborted) throw stopped(this.signal);
      const count = Math.min(asked, left);
      const { rows, bytes } = await fetchRows(session, operation, count, this.signal, columns);
      if (rows.length === 0) {
        this.complete = true;
        return { rows, done: true };
      }
      asked = nextFetchRows(count, rows.length, bytes);
      left -= rows.length;
      return { rows, done: left === 0 };
    };
    return readerSource(
      columns.map(({ type }, index): Column => ({ name: names[index] as string, type })),
      {
        read: async () => {
          try {
            return await read();
          } catch (error) {
            await this.settle();
            throw toThrown(error);
          }
        },
        close: async () => {
          await this.settle();
        },
      },
    );
  }

  /** Closes the statement and gives its session back, or ends the session where the statement was stopped. */
  private settle(): Promise<void> {
    this.settling ??= this.release().finally(this.ended);
    return this.settling;
  }

  private async release(): Promise<void> {
    const { held, operation, scope } = this;
    if (held === undefined) return;
    const { session } = held;
    if ((this.signal.aborted && !this.complete) || !session.usable) {
      // Behind the caller, who is answered at once.
      this.sessions.end(session, this.complete ? undefined : operation);
    } else if (operation !== undefined) {
      try {
        await close(session, operation, AbortSignal.timeout(CLOSE_TIMEOUT_MS));
      } catch {
        // Every row that was asked for is read, so the answer stands. The session cannot be used again.
        this.sessions.end(session);
      }
    }
    if (scope === undefined) this.sessions.release(held);
  }
}
