/**
 * A query, in the server's own read-only transaction. A small result is answered whole; of a larger one the rows are
 * read as they are asked for, and what is not read is let go of at the server when the result is closed.
 */
import {
  readerSource,
  type ResultSource,
  ROW_QUEUE_BYTES,
  ROW_QUEUE_ROWS,
  rowsSource,
  type RowBatch,
  type SourceEnd,
} from "@libredb/provider-sdk/calls";
import { asSentence, SpannerError } from "./errors";
import { type LaneAnswer, type LaneInput } from "./lane";
import type { Part, ResultBudget } from "./part-decoder";
import { beginQuery, type Holder, letGo } from "./query-call";
import { writeReason } from "./read-only";
import { placedIn } from "./refusals";
import { columnsOf, RowAssembler } from "./rows";
import { END_WAIT_MS, RUN_SENTENCES, stoppedRun } from "./runs";

export const QUERY_SENTENCES = Object.freeze({
  ended: "The query was ended and its session deleted. Spanner ends its work in the background.",
  left: "The query was left. Spanner did not confirm that its session was deleted.",
  cutShort: "Spanner's answer ended before its last row was whole.",
  notWhole: "The rows shown before this are not the whole result.",
});
const S = QUERY_SENTENCES;

class Query {
  private readonly holder: Holder = {};
  private readonly budget: ResultBudget;
  private assembler = new RowAssembler([]);
  private held: unknown[][] = [];
  private pending: Part | undefined;
  /** How many rows the page still takes. */
  private left: number;
  /** How many rows were read. */
  private count = 0;
  /** No row is left to be read: the stream ended, or the page is full. */
  private done = false;
  /** The stream ended with its last row whole, so `count` is the result's own. */
  private whole = false;
  private failed = false;
  private stopped: Promise<never> | undefined;

  constructor(private readonly input: LaneInput) {
    const { page } = input;
    this.left = "unlimited" in page ? Number.POSITIVE_INFINITY : page.limit;
    this.budget = input.budgetFor();
  }

  async start(): Promise<LaneAnswer> {
    const { client, sessions, run, statement, deadline, page } = this.input;
    run.late = S.left;
    try {
      if (run.stopping.aborted) throw stoppedRun(true, RUN_SENTENCES.neverSent);
      const { first } = await beginQuery(
        {
          client,
          sessions,
          use: "statement",
          sql: statement.text,
          time: { deadline: deadline + END_WAIT_MS, signal: run.stopping },
          budget: this.budget,
          isRead: writeReason(statement) === undefined,
        },
        this.holder,
      );
      const fields = first?.fields ?? [];
      const columns = columnsOf(fields, statement.dialect);
      this.assembler = new RowAssembler(fields);
      this.pending = first;
      if (first === undefined) this.end();
      while (!this.done && this.held.length < ROW_QUEUE_ROWS && this.budget.taken < ROW_QUEUE_BYTES) {
        // oxlint-disable-next-line no-await-in-loop -- the parts of one answer come one after the other.
        await this.readPart();
      }
      return { results: [this.source(columns)], warnings: [], pageApplied: !("unlimited" in page) };
    } catch (error) {
      throw await this.failure(error);
    }
  }

  private source(columns: ResultSource["columns"]): ResultSource {
    if (this.done) return rowsSource(columns, this.held, this.whole ? this.count : undefined);
    // Nobody may be reading when the stop comes, and the statement is ended all the same.
    const { stopping } = this.input.run;
    const stop = (): void => void this.endStopped().catch(() => undefined);
    if (stopping.aborted) stop();
    else stopping.addEventListener("abort", stop, { once: true });
    return readerSource(columns, {
      read: () => this.read(),
      close: async (): Promise<SourceEnd> => {
        stopping.removeEventListener("abort", stop);
        const ended = this.done || this.failed;
        this.held = [];
        if (!ended && this.stopped === undefined) this.leave();
        return this.whole ? { rowCount: this.count } : {};
      },
    });
  }

  private async read(): Promise<RowBatch> {
    try {
      if (this.stopped !== undefined) await this.stopped;
      while (this.held.length === 0 && !this.done) {
        // oxlint-disable-next-line no-await-in-loop -- the parts of one answer come one after the other.
        await this.readPart();
      }
    } catch (error) {
      const failure = await this.failure(error);
      if (this.count === 0 || !(failure instanceof SpannerError)) throw failure;
      throw new SpannerError(failure.kind, `${asSentence(failure.message)} ${S.notWhole}`, failure.facts);
    }
    const rows = this.held;
    this.held = [];
    return { rows, done: this.done };
  }

  /** Takes the rows of the next part, no more than the page wants. */
  private async readPart(): Promise<void> {
    const part = this.pending ?? (await this.holder.stream?.read());
    this.pending = undefined;
    if (this.input.run.stopping.aborted) return this.endStopped();
    if (part === undefined) {
      if (!this.assembler.isWhole) throw new SpannerError("connection", S.cutShort);
      return this.end();
    }
    for (const row of this.assembler.take(part)) {
      if (this.left === 0) break;
      this.held.push(row);
      this.count += 1;
      this.left -= 1;
    }
    if (this.left === 0) this.leave();
  }

  private end(): void {
    const { sessions, run } = this.input;
    const { session } = this.holder;
    this.done = true;
    this.whole = true;
    this.holder.session = undefined;
    if (session !== undefined) sessions.release(session);
    run.over({ stopped: false });
  }

  /** The page is full or the result closed: the rest of the query is ended behind the answer. */
  private leave(): void {
    const { sessions, run } = this.input;
    this.done = true;
    letGo(sessions, this.holder, undefined);
    run.over({ stopped: false });
  }

  /** Ends the query for the stop of its run, once however many ask for it. */
  private endStopped(): Promise<never> {
    this.stopped ??= (async () => {
      const { sessions, run } = this.input;
      const { session, stream } = this.holder;
      this.holder.session = undefined;
      stream?.cancel();
      const confirmed = session === undefined || (await sessions.drop(session));
      const sentence = stream === undefined ? RUN_SENTENCES.neverSent : confirmed ? S.ended : S.left;
      run.over({ stopped: confirmed, sentence });
      throw stoppedRun(confirmed, sentence);
    })();
    return this.stopped;
  }

  /** What `error` is told as; whatever the query held is let go of. */
  private async failure(error: unknown): Promise<unknown> {
    const { sessions, run, statement } = this.input;
    if (run.stopping.aborted && !this.failed) return this.endStopped().catch((stopped: unknown) => stopped);
    if (!this.failed) letGo(sessions, this.holder, error);
    this.failed = true;
    run.over({ stopped: false });
    return placedIn(error, statement.text);
  }
}

export function runQuery(input: LaneInput): Promise<LaneAnswer> {
  return new Query(input).start();
}
