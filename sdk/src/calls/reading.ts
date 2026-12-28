/**
 * The provider's side of a result read as it is asked for, so a large one never stands in memory whole.
 *
 * `readerSource` is the result source over a `RowReader`, which answers the next rows of a result still being read: it
 * asks for more only when it holds none, and cuts what it holds to each pull's limit with the pull's own measure.
 * `rowQueue` holds the rows of a driver that pushes them, as one with a row event does, until such a reader reads them:
 * it makes the driver wait while it is full, and lets it go on once its rows are read. The rows in memory are then at
 * most the queue's, the ones that were already on their way when the driver was told to wait, and the ones being read.
 *
 * A package that answers a result this way still answers `execute` with the whole result where it is small: it waits for
 * `RowQueue.filled`, and where the queue has `ended` by then it holds every row, the count and all the engine said. Of
 * a larger one the reader reads the queue, and its close is `RowQueue.discard` where the statement is read to its end,
 * followed by what the end said.
 */
import { BATCH_MAX_BYTES } from "./results";
import type { BatchLimit, Column, ResultSource, RowBatch, SourceEnd } from "./types";

/** The bytes a row queue holds before it makes its driver wait: a quarter of a batch. */
export const ROW_QUEUE_BYTES = BATCH_MAX_BYTES / 4;

/** The rows a row queue holds before it makes its driver wait, however small they are. */
export const ROW_QUEUE_ROWS = 10_000;

/** A result still being read. */
export interface RowReader {
  /**
   * The rows that follow the ones answered before, as many as the reader comes by at once, at least one unless it is
   * `done`: whether none is left after these. It is not called again after that, nor before it has answered.
   */
  read(): Promise<RowBatch>;
  /** Ends the result as `ResultSource.close` does, and says what that says. */
  close(): Promise<SourceEnd | void>;
}

/** What a source states of itself beside its columns. */
export type StatedOfSource = Pick<ResultSource, "rowCount" | "sparseRows" | "runsWhole" | "jsonTexts">;

/**
 * A result source over the rows `reader` answers, with what `stated` says of them. Each `next` answers the rows that
 * follow, at most `limit.maxRows` of them and at most `limit.maxBytes` of their size as `limit.measure` counts it,
 * except that a row larger than that comes alone. It answers from the rows it holds, and reads the next ones only when
 * it holds none, so a batch is smaller than its limit where the reader's rows are.
 */
export function readerSource(columns: readonly Column[], reader: RowReader, stated: StatedOfSource = {}): ResultSource {
  let rows: RowBatch["rows"] = [];
  let at = 0;
  let last = false;
  let closed = false;
  return Object.freeze({
    columns,
    ...stated,
    async next(limit: BatchLimit): Promise<RowBatch> {
      if (closed) throw new Error("The result source was closed, so it answers no more batches.");
      if (at === rows.length && !last) {
        ({ rows, done: last } = await reader.read());
        at = 0;
      }
      const from = at;
      let bytes = 0;
      while (at < rows.length && at - from < limit.maxRows) {
        const size = limit.measure(rows[at]!);
        if (at > from && bytes + size > limit.maxBytes) break;
        bytes += size;
        at += 1;
      }
      return { rows: rows.slice(from, at), done: last && at === rows.length };
    },
    close(): Promise<SourceEnd | void> {
      closed = true;
      rows = [];
      return reader.close();
    },
  });
}

/** How a row queue drives the driver that fills it. */
export interface RowFlow {
  /** Makes the driver wait: no row after the ones already on their way. */
  pause(): void;
  /** Lets the driver go on. It may hand over, before it answers, the rows and the end it had already come by. */
  resume(): void;
}

/** The rows of a driver that pushes them, held until they are read. */
export interface RowQueue {
  /** Whether the result ended, so the rows held are the last. */
  readonly ended: boolean;
  /** Takes `row`, which came as `bytes` bytes, and makes the driver wait where the queue is full with it. */
  push(row: readonly unknown[], bytes: number): void;
  /** The result ended: no row comes after the ones taken, and a driver made to wait is let go on. */
  end(): void;
  /**
   * The result failed: `error` is the answer to every call waiting and to every read after it, the rows held and any
   * still to come are dropped, and a driver made to wait is let go on.
   */
  fail(error: unknown): void;
  /** Settles once the queue is full or the result `ended`, and takes nothing out. */
  filled(): Promise<void>;
  /** Every row held, once the queue is full or the result `ended`, as `RowReader.read` answers them. */
  read(): Promise<RowBatch>;
  /**
   * Drops the rows held and every one to come, lets the driver go on, and settles once the result ended. It throws the
   * failure of a result nobody was told of yet; one that `read` or `filled` threw already is not thrown again.
   */
  discard(): Promise<void>;
}

/** A row queue over the driver `flow` drives, full at `ROW_QUEUE_BYTES` or `ROW_QUEUE_ROWS`. */
export function rowQueue(flow: RowFlow): RowQueue {
  let rows: (readonly unknown[])[] = [];
  let bytes = 0;
  /** Whether the driver was made to wait, which it is while the queue is full and the result has not ended. */
  let paused = false;
  let ended = false;
  let kept = true;
  let failure: { readonly error: unknown } | undefined;
  /** Whether a call threw the failure. */
  let told = false;
  let waiting: (() => void)[] = [];

  /** Lets the driver go on where it was made to wait. */
  function letGo(): void {
    if (!paused) return;
    paused = false;
    flow.resume();
  }

  /** Empties the queue, and answers what it held. */
  function empty(): (readonly unknown[])[] {
    const held = rows;
    rows = [];
    bytes = 0;
    letGo();
    return held;
  }

  /** Has every waiting call look at the queue again. */
  function wake(): void {
    const woken = waiting;
    waiting = [];
    for (const look of woken) look();
  }

  /** Settles once `ready` answers true, or with the result's failure. */
  async function until(ready: () => boolean): Promise<void> {
    const over = (): boolean => {
      if (failure === undefined) return ready();
      told = true;
      throw failure.error;
    };
    // oxlint-disable-next-line no-await-in-loop -- each turn waits for the driver's next step.
    while (!over()) await new Promise<void>((resolve) => waiting.push(resolve));
  }

  return Object.freeze({
    get ended() {
      return ended;
    },
    push(row: readonly unknown[], size: number): void {
      if (!kept) return;
      rows.push(row);
      bytes += size;
      if (paused || (bytes < ROW_QUEUE_BYTES && rows.length < ROW_QUEUE_ROWS)) return;
      paused = true;
      flow.pause();
      wake();
    },
    end(): void {
      ended = true;
      letGo();
      wake();
    },
    fail(error: unknown): void {
      failure = { error };
      kept = false;
      empty();
      wake();
    },
    filled: () => until(() => paused || ended),
    async read(): Promise<RowBatch> {
      await until(() => paused || ended);
      // Read before the driver goes on: what it hands over within that is the next read's.
      const done = ended;
      return { rows: empty(), done };
    },
    async discard(): Promise<void> {
      kept = false;
      empty();
      if (!told) await until(() => ended);
    },
  });
}
