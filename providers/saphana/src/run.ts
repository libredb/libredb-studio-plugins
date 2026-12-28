/**
 * One statement from its text to the end of its results: sent once, its rows read as Studio asks for them, its cursors
 * and its prepared form closed, and its connection given back. A statement that is stopped, by the call, by a cancel or
 * by the end of its scope, has its connection closed, which makes the server end it and roll it back.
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
  type Warning,
} from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { toCesu } from "./cesu";
import {
  type Answer,
  type AnswerPart,
  ByteReader,
  FUNCTION,
  HOLD_CURSORS,
  MESSAGE,
  neededPart,
  PART,
  partOf,
  type RequestPart,
} from "./codec";
import {
  cancelledError,
  connectionError,
  ConnectionLostError,
  LOST_WHILE_RUNNING,
  MalformedError,
  refusedBeforeSend,
  stopped,
  toThrown,
} from "./errors";
import { parametersPart } from "./parameters";
import { CursorReader, resultSets, type ResultSet } from "./result";
import { type Reply, type Sending, statementRequest } from "./session";
import type { Lease } from "./sessions";
import { typeName } from "./values";

/** How long the ends of a statement's cursors and of its prepared form may take. */
const CLOSE_TIMEOUT_MS = 2_000;

/** The statement a run carries out. */
export type Statement = Pick<ExecuteRequest, "statement" | "params" | "page">;

export class Run {
  private readonly stop = new AbortController();
  private readonly signal: AbortSignal;
  private lease: Lease | undefined;
  /** The prepared form of the statement, where it has parameters. */
  private prepared: RequestPart | undefined;
  private cursors: readonly CursorReader[] = [];
  /** How many results are not closed yet. */
  private open = 0;
  private answering: Promise<ExecuteAnswer> | undefined;
  private settling: Promise<void> | undefined;

  /** `ended` is called once nothing of the statement is left. */
  constructor(
    readonly scope: string | undefined,
    ctx: CallContext,
    private readonly ended: () => void,
  ) {
    this.signal = AbortSignal.any([ctx.signal, this.stop.signal]);
  }

  /** Stops the statement, and settles once its connection was closed. */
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
    { statement, params, page }: Statement,
    lend: (signal: AbortSignal) => Promise<Lease>,
  ): Promise<ExecuteAnswer> {
    const started = performance.now();
    try {
      const lease = await lend(this.signal);
      this.lease = lease;
      if (this.signal.aborted) throw stopped(this.signal);
      const sending = { commits: lease.commits, options: HOLD_CURSORS, statement };
      const { reply, columns } = await this.send(lease, statement, params, sending);
      const sources = this.sourcesOf(lease, reply.answer, columns, page);
      if (this.open === 0) await this.settle();
      const notices: Warning[] = lease.notice === undefined ? [] : [{ message: lease.notice }];
      return {
        results: sources.length === 0 ? [rowsSource([], [], changedRows(reply.answer))] : sources,
        warnings: [...notices, ...reply.warnings],
        executionTimeMs: Math.round(performance.now() - started),
        pageApplied: false,
      };
    } catch (error) {
      return this.fail(error);
    }
  }

  /** Ends the statement for `error`. A connection whose bytes could not be read is not used again. */
  private async fail(error: unknown): Promise<never> {
    if (error instanceof MalformedError) this.lease?.session.close();
    await this.settle();
    throw toThrown(error);
  }

  private async send(
    { session }: Lease,
    text: string,
    params: readonly unknown[] | undefined,
    sending: Sending,
  ): Promise<{ readonly reply: Reply; readonly columns?: AnswerPart | undefined }> {
    if (params === undefined || params.length === 0) {
      return { reply: await this.running(session.ask(statementRequest(text), this.signal, sending)) };
    }
    const values = parametersPart(params);
    const command = { kind: PART.command, count: 1, body: toCesu(text) };
    const { answer } = await session.ask({ type: MESSAGE.prepare, parts: [command] }, this.signal, sending);
    const id = { kind: PART.statementId, count: 1, body: Buffer.from(neededPart(answer, PART.statementId).body) };
    this.prepared = id;
    const takes = partOf(answer, PART.parameterTypes)?.count ?? 0;
    if (takes !== params.length) {
      throw refusedBeforeSend(`The statement takes ${takes} parameters and was given ${params.length}.`);
    }
    const request = { type: MESSAGE.executePrepared, parts: [id, values] };
    const reply = await this.running(session.ask(request, this.signal, sending));
    return { reply, columns: partOf(answer, PART.columns) };
  }

  /** What `answer` is of the request that runs the statement: nobody can say what a lost one did. */
  private async running(answer: Promise<Reply>): Promise<Reply> {
    try {
      return await answer;
    } catch (error) {
      throw error instanceof ConnectionLostError ? connectionError(LOST_WHILE_RUNNING) : error;
    }
  }

  private sourcesOf(
    lease: Lease,
    answer: Answer,
    prepared: AnswerPart | undefined,
    page: ExecuteRequest["page"],
  ): readonly ResultSource[] {
    // One more than the page, so that Studio learns whether the page was all.
    const mostRows = "limit" in page ? page.limit + 1 : Number.POSITIVE_INFINITY;
    const sets = resultSets(answer, prepared);
    const reading = { commits: lease.commits, mostRows };
    this.cursors = sets.map((set) => new CursorReader(lease.session, set, reading, this.signal));
    for (const cursor of this.cursors) cursor.start();
    const sources = sets.map((set, index) => this.sourceOf(set, this.cursors[index] as CursorReader));
    this.open = sources.length;
    return sources;
  }

  private sourceOf({ columns }: ResultSet, reader: CursorReader): ResultSource {
    const names = uniqueFieldNames(columns.map(({ name }) => name));
    let closed = false;
    const described = columns.map((column, index): Column => ({
      name: names[index] as string,
      type: typeName(column),
    }));
    return readerSource(described, {
      read: async (): Promise<RowBatch> => {
        try {
          if (this.signal.aborted) throw stopped(this.signal);
          return await reader.read();
        } catch (error) {
          return this.fail(error);
        }
      },
      close: async () => {
        if (closed) return;
        closed = true;
        if (!this.signal.aborted) await this.tidy((signal) => reader.close(signal));
        this.open -= 1;
        if (this.open === 0) await this.settle();
      },
    });
  }

  /** Ends something on the server that the caller does not wait for. A connection that fails at it is closed. */
  private async tidy(work: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
    if (this.lease?.session.usable !== true) return;
    try {
      await work(AbortSignal.timeout(CLOSE_TIMEOUT_MS));
    } catch {
      // Every row that was asked for is read, so the answer stands.
      this.lease.session.close();
    }
  }

  /** Gives the connection back, or closes it where the statement was stopped before its end. */
  private settle(): Promise<void> {
    this.settling ??= this.release().finally(this.ended);
    return this.settling;
  }

  private async release(): Promise<void> {
    const { lease, prepared } = this;
    if (lease === undefined) return;
    if (this.signal.aborted) return lease.release(true);
    // A failure leaves the cursors of the other results open too.
    for (const cursor of this.cursors) {
      // oxlint-disable-next-line no-await-in-loop -- one request follows another on a connection.
      await this.tidy((signal) => cursor.close(signal));
    }
    if (prepared !== undefined) {
      await this.tidy((signal) =>
        lease.session.ask({ type: MESSAGE.dropStatement, parts: [prepared] }, signal, { commits: lease.commits }),
      );
    }
    lease.release(false);
  }
}

/** The rows a statement without a result changed, where the server counts them. */
function changedRows(answer: Answer): number | undefined {
  const part = partOf(answer, PART.rowsAffected);
  const counts = (Object.values(FUNCTION) as readonly number[]).includes(answer.functionCode);
  if (part === undefined || !counts) return undefined;
  const reader = new ByteReader(part.body);
  let total = 0;
  for (let index = 0; index < part.count; index++) {
    const rows = reader.i32();
    // The server's word for a change it does not count.
    if (rows < 0) return undefined;
    total += rows;
  }
  return total;
}
