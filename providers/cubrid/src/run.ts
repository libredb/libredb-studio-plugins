/**
 * One statement from its text to the end of its rows: read by the server, run once, its rows read as Studio asks for
 * them, its handle closed and its connection given back. A stop reaches the request that is out, as `stop.ts` says, and
 * leaves the connection to the others on it.
 *
 * A statement whose connection is lost before it was told to run did not run. It is prepared on a new connection, once,
 * where the statements before it on the lost one had only read, and refused where they had done anything else.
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
import { type Executed, type Prepared, STATEMENT, withoutNul } from "./codec";
import {
  cancelledError,
  COMMIT_UNANSWERED,
  connectionError,
  ConnectionLostError,
  CubridError,
  LOST_WHILE_RUNNING,
  neverRan,
  neverRanAnew,
  stopped,
  stoppedUnsent,
  toThrown,
} from "./errors";
import { RowReader } from "./result";
import type { Session } from "./session";
import type { Lease } from "./sessions";
import { asksOfLast, leavesState, positionOf } from "./statement";
import { firstWords } from "./tokens";
import { typeName } from "./values";

/** The statement a run carries out. */
export interface Statement extends Pick<ExecuteRequest, "statement" | "page"> {
  /** Its text in the encoding of the connection. */
  readonly text: Buffer;
}

/** The kinds whose count of rows is of the rows they changed. */
const CHANGES: ReadonlySet<number> = new Set([STATEMENT.insert, STATEMENT.update, STATEMENT.delete, STATEMENT.merge]);
/** How much longer than the call the server may take, so that the end of the call is seen as what it is. */
const SERVER_TIME_MARGIN_MS = 200;
const MOST_TIME_MS = 2_147_483_647;

/** Whether a statement of kind `type` ended the transaction it ran in. */
function endsTransaction(type: number, statement: string): boolean {
  if (type !== STATEMENT.rollback) return type === STATEMENT.commit;
  const [verb, ...rest] = firstWords(statement, 3);
  return !(verb === "ROLLBACK" && (rest[0] === "TO" || (rest[0] === "WORK" && rest[1] === "TO")));
}

export class Run {
  private readonly stop = new AbortController();
  private readonly signal: AbortSignal;
  private readonly deadline: number;
  private lease: Lease | undefined;
  private prepared: Prepared | undefined;
  private answering: Promise<ExecuteAnswer> | undefined;
  private settling: Promise<void> | undefined;

  /** `ended` is called once nothing of the statement is left. */
  constructor(
    readonly scope: string | undefined,
    { signal, deadline }: CallContext,
    private readonly ended: () => void,
  ) {
    this.signal = AbortSignal.any([signal, this.stop.signal]);
    this.deadline = deadline;
  }

  /** Stops the statement, and settles once its connection was given back. */
  async cancel(): Promise<void> {
    this.stop.abort(cancelledError());
    // While `execute` has not answered it may still be given a connection, so it gives back what it has itself.
    await this.answering?.catch(() => {});
    await this.settle();
  }

  /** Sends the statement on the connection `lend` answers. */
  execute(statement: Statement, lend: (signal: AbortSignal) => Promise<Lease>): Promise<ExecuteAnswer> {
    this.answering = this.answer(statement, lend);
    return this.answering;
  }

  private async answer(
    { statement, text, page }: Statement,
    lend: (signal: AbortSignal) => Promise<Lease>,
  ): Promise<ExecuteAnswer> {
    const started = performance.now();
    try {
      let lease = await this.hold(lend);
      let executed = await this.send(lease, statement, text);
      if (executed === undefined) {
        lease = await this.hold(this.replace(lease, statement));
        executed = await this.send(lease, statement, text);
        if (executed === undefined) throw neverRan();
      }
      const source = await this.sourceOf(lease.session, executed, page);
      const warnings = executed.more
        ? [{ message: "The text goes on after the statement that ran. Only that first statement was run." }]
        : [];
      return {
        results: [source],
        warnings,
        executionTimeMs: Math.round(performance.now() - started),
        pageApplied: !("unlimited" in page),
      };
    } catch (error) {
      return this.fail(error);
    }
  }

  private async fail(error: unknown): Promise<never> {
    await this.settle();
    throw toThrown(error);
  }

  /** Takes the connection `lend` answers. */
  private async hold(lend: (signal: AbortSignal) => Promise<Lease>): Promise<Lease> {
    const lease = await lend(this.signal);
    this.lease = lease;
    lease.session.openReads += 1;
    if (this.signal.aborted) throw stoppedUnsent(this.signal);
    return lease;
  }

  /** Has the server read the statement, and answers undefined where the connection was lost before it had. */
  private async prepare(
    { session, ending, loss }: Lease,
    statement: string,
    text: Buffer,
  ): Promise<Prepared | undefined> {
    const ready = (): void => {
      const why = session.usable ? loss() : undefined;
      if (why !== undefined) throw why;
    };
    const positionIn = (words: string): number | undefined => positionOf(statement, words, session.charset);
    try {
      return await session.prepare(text, ending === "commit", { signal: this.signal, ready, positionIn });
    } catch (error) {
      if (error instanceof ConnectionLostError) return undefined;
      throw error;
    }
  }

  /**
   * Gives back `lease`, whose connection was lost, for a new one.
   *
   * @throws {CubridError} Where something went with the lost one, which the statement would run without.
   */
  private replace(lease: Lease, statement: string): (signal: AbortSignal) => Promise<Lease> {
    const { session, again } = lease;
    if (again === undefined || session.holdsState || session.openReads > 1 || asksOfLast(statement)) {
      throw neverRan(lease.loss());
    }
    this.lease = undefined;
    this.prepared = undefined;
    session.openReads -= 1;
    lease.release();
    return async (signal) => {
      try {
        return await again(signal);
      } catch (error) {
        throw error instanceof CubridError && !signal.aborted ? neverRanAnew(error) : error;
      }
    };
  }

  /** Has the server read and run the statement, and answers undefined where the connection was lost before it was told to. */
  private async send(lease: Lease, statement: string, text: Buffer): Promise<Executed<unknown> | undefined> {
    const { session, ending, readsOnly, loss } = lease;
    const { signal } = this;
    const prepared = await this.prepare(lease, statement, text);
    if (prepared === undefined) return undefined;
    this.prepared = prepared;
    const positionIn = (words: string): number | undefined => positionOf(statement, words, session.charset);
    const commits = ending === "commit";
    if (readsOnly && prepared.type !== STATEMENT.select) {
      throw new CubridError(
        "refused-before-send",
        "CUBRID says this statement does not only read, so it was not run: this connection is read-only.",
      );
    }
    if (signal.aborted) throw stopped(signal);
    const fetches = prepared.columns.length > 0;
    let sent = false;
    const ready = (): void => {
      if (!session.usable) return;
      const why = loss();
      if (why !== undefined) throw why;
      sent = true;
      session.holdsState ||= leavesState(statement);
    };
    let executed: Executed<unknown>;
    try {
      executed = await session.execute(prepared, {
        signal,
        ready,
        positionIn,
        commits,
        fetches,
        timeoutMs: this.timeLeft(),
      });
    } catch (error) {
      if (!sent && error instanceof ConnectionLostError) return undefined;
      // Nobody can say what a statement did whose answer was lost, so the next one of its scope is not sent unasked.
      if (!session.usable) session.holdsState = true;
      throw error instanceof ConnectionLostError ? connectionError(LOST_WHILE_RUNNING) : error;
    }
    if (endsTransaction(prepared.type, statement)) session.transactionEnded = true;
    // The server commits a query once its last row was read, and until then others wait for the table. The rows that
    // are left outlive a commit. What ran is so committed also where the call was stopped meanwhile.
    if (commits && executed.page?.last === false) await this.commitRead(session);
    return executed;
  }

  private async commitRead(session: Session): Promise<void> {
    try {
      await session.commitRead();
    } catch (error) {
      if (!(error instanceof ConnectionLostError)) throw error;
      session.holdsState = true;
      const { kind } = this.signal.aborted ? stopped(this.signal) : error;
      throw new CubridError(kind, COMMIT_UNANSWERED);
    }
  }

  private timeLeft(): number {
    const left = Math.max(0, this.deadline - Date.now()) + SERVER_TIME_MARGIN_MS;
    return left < MOST_TIME_MS ? Math.ceil(left) : 0;
  }

  private async sourceOf(
    session: Session,
    { page, ...executed }: Executed<unknown>,
    wanted: ExecuteRequest["page"],
  ): Promise<ResultSource> {
    const prepared = this.prepared as Prepared;
    if (page === undefined) {
      await this.settle();
      return rowsSource([], [], CHANGES.has(prepared.type) ? executed.total : undefined);
    }
    // Studio counts the row that tells it whether the result goes on into the page.
    const most = "limit" in wanted ? wanted.limit : Number.POSITIVE_INFINITY;
    const reader = new RowReader(session, prepared, { ...executed, page }, most, this.signal);
    const names = uniqueFieldNames(prepared.columns.map(({ label }) => session.charset.decode(withoutNul(label))));
    const columns = prepared.columns.map((column, index): Column => {
      const type = typeName(column);
      return { name: names[index] as string, ...(type === undefined ? {} : { type }) };
    });
    return readerSource(columns, {
      read: async (): Promise<RowBatch> => {
        try {
          if (this.signal.aborted) throw stopped(this.signal);
          return await reader.read();
        } catch (error) {
          return this.fail(error);
        }
      },
      textPlaces: reader.textPlaces,
      close: () => this.settle(),
    });
  }

  /** Ends what the statement left open and gives the connection back. */
  private settle(): Promise<void> {
    this.settling ??= this.release().finally(this.ended);
    return this.settling;
  }

  private async release(): Promise<void> {
    const { lease, prepared } = this;
    if (lease === undefined) return;
    const { session, ending } = lease;
    session.openReads -= 1;
    // A rollback ends every result of the connection, so it stands behind the last one that is open.
    const rollsBack = ending === "rollback" && session.openReads === 0;
    if (prepared !== undefined || rollsBack) {
      await session.tidy(async (asking) => {
        if (prepared !== undefined) await session.closeHandle(prepared, ending === "commit", asking).catch(() => {});
        if (rollsBack) await session.end(false, asking);
      });
    }
    lease.release();
  }
}
