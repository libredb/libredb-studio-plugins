/**
 * One statement from its send to the end of its result, on a connection where each call waits for the one before it.
 *
 * A result that is small is answered whole. Of a larger one the first rows are answered and the rest is read as Studio
 * asks for it, on the connection it holds until the result ended: at its last row, at a failure, or where it is stopped,
 * by a cancel, by an abort of the call, by its close or by the end of the session.
 */
import {
  ROW_QUEUE_BYTES,
  ROW_QUEUE_ROWS,
  type RowBatch,
  type RowReader,
  type SourceEnd,
} from "@libredb/provider-sdk/calls";
import type oracledb from "oracledb";
import { mapDriverError, type OracleError, resultClosedError } from "./errors";
import { ResultRows, type ValueForm } from "./rows";

/**
 * The calls of a connection, one after the other. The driver has them wait for one another too, but for `break()`: one
 * that comes once the server had already answered ends the next call instead, whichever statement that is of (ORA-01013).
 * So a break is sent only while a call of the statement it is meant for is under way, and the connection makes one more
 * round trip after it, which takes such a late answer, before anything else is sent on it.
 */
export class Lane {
  private turn: Promise<void> = Promise.resolve();
  /** Whose call is under way. */
  private caller: object | undefined;
  private broken: Promise<void> | undefined;
  /** Fails what the driver was asked for and has not settled. */
  private abandon: ((reason: OracleError) => void) | undefined;
  private endReason: OracleError | undefined;

  constructor(readonly connection: oracledb.Connection) {}

  /** Has `caller` make `call` once every one before it is over. */
  call<Answer>(caller: object, call: () => Promise<Answer>): Promise<Answer> {
    const answer = this.turn.then(() => {
      if (this.endReason !== undefined) throw this.endReason;
      this.caller = caller;
      return this.settled(call);
    });
    const over = (): Promise<void> => {
      this.caller = undefined;
      return this.mended();
    };
    this.turn = answer.then(over, over);
    return answer;
  }

  /** Settles once every call is over and nothing a break left waits for the next one. */
  idle(): Promise<void> {
    return this.turn;
  }

  /** Breaks the call of `caller` where one is under way. */
  async break(caller: object): Promise<void> {
    if (this.caller !== caller) return;
    this.broken = this.connection.break();
    await this.broken;
  }

  /** The pool closed the connection, after which the driver settles nothing that was under way: that fails for `reason`. */
  end(reason: OracleError): void {
    this.endReason = reason;
    this.abandon?.(reason);
  }

  private settled<Answer>(call: () => Promise<Answer>): Promise<Answer> {
    return new Promise<Answer>((resolve, reject) => {
      this.abandon = reject;
      call().then(resolve, reject);
    }).finally(() => {
      this.abandon = undefined;
    });
  }

  private async mended(): Promise<void> {
    if (this.broken === undefined || this.endReason !== undefined) return;
    const { broken } = this;
    this.broken = undefined;
    // A break the driver refused was not sent, and one the server had answered already fails this call and no other.
    await this.settled(() => broken.then(() => this.connection.ping())).catch(() => {});
  }
}

/** A statement as it is sent. */
export interface Statement {
  readonly text: string;
  readonly binds: unknown[];
  readonly options: oracledb.ExecuteOptions;
  /** The form of each column's values, where they have one of their own. */
  readonly formsOf: (columns: readonly oracledb.Metadata[]) => readonly (ValueForm | undefined)[];
}

/** What a statement answered. */
export interface RunAnswer {
  /** The columns of its result, where it has one. */
  readonly columns?: readonly oracledb.Metadata[];
  /** Every row, unless `reader` is there to read them. */
  readonly rows: readonly (readonly unknown[])[];
  readonly reader?: RowReader;
  readonly rowsAffected?: number | undefined;
}

export class Run {
  /** Settles once the statement is over and it uses its connection no more. */
  readonly over: Promise<void>;
  private readonly tellOver: () => void;
  private lane: Lane | undefined;
  private rows: ResultRows | undefined;
  /** Its calls that are under way or wait their turn. */
  private calls = 0;
  /** Why no further call of it is to be sent. */
  private reason: OracleError | undefined;
  private failure: OracleError | undefined;
  private isRead = false;
  private settling: Promise<void> | undefined;

  /** `take` answers the connection it runs on, and `giveBack` ends its use of it. */
  constructor(
    private readonly take: () => Promise<Lane>,
    private readonly giveBack: (lane: Lane) => Promise<void>,
  ) {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.over = promise;
    this.tellOver = resolve;
  }

  /** Sends `statement` and answers its result whole where it is small, else with the reader of its rows. */
  async answer(statement: Statement): Promise<RunAnswer> {
    try {
      const lane = await this.take();
      this.lane = lane;
      const { resultSet, metaData, rowsAffected, implicitResults } = await this.send(() =>
        lane.connection.execute(statement.text, statement.binds, { ...statement.options, resultSet: true }),
      );
      // What a PL/SQL block returns with DBMS_SQL.RETURN_RESULT is not shown, and each such result holds a cursor.
      await Promise.all((implicitResults ?? []).map((result) => result.close()));
      if (resultSet === undefined) {
        await this.settle();
        return { rows: [], rowsAffected };
      }
      const columns = metaData ?? [];
      this.rows = new ResultRows(resultSet, columns, statement.formsOf(columns), (call) => this.send(call));
      const first = await firstRows(this.rows);
      if (!first.done) return { columns, rows: [], reader: this.readerFrom(first) };
      await this.settle();
      return { columns, rows: first.rows };
    } catch (error) {
      await this.settle();
      throw mapDriverError(error);
    }
  }

  /**
   * Has the statement not go on, for `reason`: a call under way is broken, a result that waits for its reader is ended,
   * and nothing more is sent. Answers whether there was a statement to stop; false too where the driver refused the
   * break, and the statement goes on.
   */
  async stop(reason: OracleError): Promise<boolean> {
    if (this.settling !== undefined) return false;
    this.reason ??= reason;
    if (this.lane === undefined) return true;
    if (this.calls === 0) {
      void this.settle();
      return true;
    }
    try {
      await this.lane.break(this);
      return true;
    } catch {
      this.reason = undefined;
      return false;
    }
  }

  /** The pool closed its connection, so it is over, for `reason`. */
  end(reason: OracleError): void {
    this.lane?.end(reason);
  }

  private send<Answer>(call: () => Promise<Answer>): Promise<Answer> {
    this.calls += 1;
    return this.lane!.call(this, () => {
      if (this.reason !== undefined) throw this.reason;
      return call();
    }).finally(() => {
      this.calls -= 1;
    });
  }

  /** The reader of a result whose first rows are `first`. */
  private readerFrom(first: RowBatch): RowReader {
    let held: RowBatch | undefined = first;
    return {
      read: () => {
        const rows = held;
        held = undefined;
        return rows === undefined || this.reason !== undefined ? this.read() : Promise.resolve(rows);
      },
      close: async (): Promise<SourceEnd> => {
        held = undefined;
        await this.stop(resultClosedError());
        await this.settle();
        return this.isRead ? { rowCount: this.rows!.count } : {};
      },
    };
  }

  /** The rows after the ones read before. A failure is the answer to every later read too. */
  private read(): Promise<RowBatch> {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    return this.rows!.read().then(
      ({ bytes: _bytes, ...part }) => {
        if (!part.done) return part;
        this.isRead = true;
        return this.settle().then(() => part);
      },
      async (error: unknown) => {
        this.failure = this.reason ?? mapDriverError(error);
        await this.settle();
        throw this.failure;
      },
    );
  }

  private settle(): Promise<void> {
    this.settling ??= this.release();
    return this.settling;
  }

  private async release(): Promise<void> {
    // In turn, since the driver ends no cursor that is still being fetched from, and leaves it open. The rows that were
    // asked for are read, so an answer stands whatever this says.
    const { lane, rows } = this;
    if (lane !== undefined && rows !== undefined) await lane.call(this, () => rows.close()).catch(() => {});
    if (this.lane !== undefined) await this.giveBack(this.lane);
    this.tellOver();
  }
}

/** The first rows of a result: all where it is small, else about as many as a reader holds. */
async function firstRows(result: ResultRows): Promise<RowBatch> {
  const rows: (readonly unknown[])[] = [];
  let bytes = 0;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one part after the other.
    const part = await result.read();
    rows.push(...part.rows);
    bytes += part.bytes;
    if (part.done) return { rows, done: true };
    if (part.nextRowBytes !== undefined) return { rows, done: false, nextRowBytes: part.nextRowBytes };
    if (bytes >= ROW_QUEUE_BYTES || rows.length >= ROW_QUEUE_ROWS) return { rows, done: false };
  }
}
