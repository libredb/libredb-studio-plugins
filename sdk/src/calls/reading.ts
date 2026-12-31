/**
 * The provider's side of a result read as it is asked for, so a large one never stands in memory whole.
 *
 * `readerSource` is the result source over a `RowReader`, which answers the next rows of a result still being read: it
 * asks for more only when it holds none, and cuts what it holds to each pull's limit with the pull's own measure.
 * `rowQueue` holds the rows of a driver that pushes them, as one with a row event does, until such a reader reads them:
 * it makes the driver wait while it is full, and lets it go on once its rows are read. The rows in memory are then at
 * most the queue's, the ones that were already on their way when the driver was told to wait, and the ones being read.
 * A driver that knows the size of a large row before it reads it announces it (`RowQueue.announce`), and the row is
 * read only once the host, which was told its size (`RowBatch.nextRowBytes`) where it reads that, asks for it.
 *
 * A package that answers a result this way still answers `execute` with the whole result where it is small: it waits for
 * `RowQueue.filled`, and where the queue has `ended` by then it holds every row, the count and all the engine said. Of
 * a larger one the reader reads the queue, and its close is `RowQueue.discard` where the statement is read to its end,
 * followed by what the end said.
 */
import { BATCH_MAX_BYTES } from "./results";
import { staysTextWarning } from "./row-parts";
import type { BatchLimit, Column, ResultSource, RowBatch, SourceEnd } from "./types";

/** The bytes a row queue holds before it makes its driver wait: a quarter of a batch. */
export const ROW_QUEUE_BYTES = BATCH_MAX_BYTES / 4;

/** The rows a row queue holds before it makes its driver wait, however small they are. */
export const ROW_QUEUE_ROWS = 10_000;

/**
 * The most one statement reads on a connection that is used again; one that read more is closed once its statement and
 * a transaction open on it ended. A server that sends a result without being asked for more fills the connection's
 * receive buffer while the driver waits. The kernel counts that buffer as the memory of Studio's container, and grows it
 * with what the connection has read, to 32 MiB on a current Linux. So a result that waits on a connection that read much
 * before takes that much at once, and on a new one little.
 */
export const CONNECTION_REUSE_MAX_BYTES = 4 * BATCH_MAX_BYTES;

/** A result still being read. */
export interface RowReader {
  /**
   * The rows that follow the ones answered before, as many as the reader comes by at once, at least one unless it is
   * `done`, which says that none is left after these, or says the size of the next (`nextRowBytes`). It is not called
   * again once it was done, nor before it has answered.
   */
  read(): Promise<RowBatch>;
  /**
   * The places of the columns in which a row read so far has its documents and lists as their text, since it has too many
   * items (`staysText`). The source says it with its end, of the rows it answered (`staysTextWarning`).
   */
  readonly textPlaces?: ReadonlySet<number>;
  /** Ends the result as `ResultSource.close` does, and says what that says. */
  close(): Promise<SourceEnd | void>;
}

/** What a source states of itself beside its columns. */
export type StatedOfSource = Pick<ResultSource, "rowCount" | "sparseRows" | "runsWhole" | "jsonTexts">;

/**
 * A result source over the rows `reader` answers, with what `stated` says of them. Each `next` answers the rows that
 * follow, at most `limit.maxRows` of them and at most `limit.maxBytes` of their size as `limit.measure` counts it,
 * except that a row larger than that comes alone. It answers from the rows it holds, and reads the next ones only when
 * it holds none, so a batch is smaller than its limit where the reader's rows are. The columns a read adds are said with
 * the first batch of its rows, and the size of the row after them with the last where the pull asks for it. A pull that
 * does not is answered the row itself where nothing stands before it. Its close says an end, an empty one where the
 * reader has nothing to say, since the rows were still coming when `execute` answered, and in which columns a row it
 * answered has its documents and lists as text (`RowReader.textPlaces`).
 */
export function readerSource(columns: readonly Column[], reader: RowReader, stated: StatedOfSource = {}): ResultSource {
  /** What was read and not answered yet. */
  let read: RowBatch = { rows: [], done: false };
  let closed = false;
  const names = columns.map(({ name }) => name);
  /** The columns, by their places, in which a row it answered has a text where others have documents or lists. */
  const texts = new Set<number>();
  return Object.freeze({
    columns,
    ...stated,
    async next(limit: BatchLimit): Promise<RowBatch> {
      if (closed) throw new Error("The result source was closed, so it answers no more batches.");
      if (read.rows.length === 0 && !read.done) {
        read = await reader.read();
        if (read.rows.length === 0 && read.nextRowBytes !== undefined && !limit.readsNextRowBytes) {
          read = await reader.read();
        }
      }
      const { rows, done, newColumns, nextRowBytes } = read;
      let taken = 0;
      let bytes = 0;
      while (taken < rows.length && taken < limit.maxRows) {
        const size = limit.measure(rows[taken]!);
        if (taken > 0 && bytes + size > limit.maxBytes) break;
        bytes += size;
        taken += 1;
      }
      const last = taken === rows.length;
      const answered = rows.slice(0, taken);
      for (const { name } of newColumns ?? []) names.push(name);
      for (const place of reader.textPlaces ?? []) {
        if (!texts.has(place) && answered.some((row) => typeof row[place] === "string")) texts.add(place);
      }
      // The ones it answers are the page's now, which may wait long for the next: values can take 50 times their text.
      read = { rows: rows.slice(taken), done, ...(nextRowBytes === undefined ? {} : { nextRowBytes }) };
      return {
        rows: answered,
        done: last && done,
        ...(newColumns === undefined ? {} : { newColumns }),
        ...(last && nextRowBytes !== undefined && limit.readsNextRowBytes ? { nextRowBytes } : {}),
      };
    },
    async close(): Promise<SourceEnd> {
      closed = true;
      read = { rows: [], done: true };
      const end = (await reader.close()) ?? {};
      if (texts.size === 0) return end;
      return { ...end, warnings: [...(end.warnings ?? []), staysTextWarning(names.filter((_, at) => texts.has(at)))] };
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
  /**
   * Says that the next row takes `bytes` bytes and that none of it needs to be read yet: the driver waits, and goes on
   * once a read asks for that row. For a row that is large by itself (`BATCH_MAX_BYTES` or more), so that the host makes
   * room for it before it is in memory.
   */
  announce(bytes: number): void;
  /** The result ended: no row comes after the ones taken, and a driver made to wait is let go on. */
  end(): void;
  /**
   * The result failed: `error` is the answer to every call waiting and to every read after it, the rows held and any
   * still to come are dropped, and a driver made to wait is let go on.
   */
  fail(error: unknown): void;
  /** Settles once the queue is full or the result `ended`, and takes nothing out. */
  filled(): Promise<void>;
  /**
   * The rows held, once the queue is full or the result `ended`, as `RowReader.read` answers them: every one, or from the
   * first on as many as take `atMost` bytes together, and one at least. Where a row was announced, its size with the last
   * of the rows before it, and it, once it came, with the read after that.
   */
  read(atMost?: number): Promise<RowBatch>;
  /**
   * Drops the rows held and every one to come, lets the driver go on, and settles once the result ended. It throws the
   * failure of a result nobody was told of yet; one that `read` or `filled` threw already is not thrown again.
   */
  discard(): Promise<void>;
}

/** A row queue over the driver `flow` drives, full at `ROW_QUEUE_BYTES` or `ROW_QUEUE_ROWS`. */
export function rowQueue(flow: RowFlow): RowQueue {
  let rows: (readonly unknown[])[] = [];
  /** What each of them came as, and all of them together. */
  let sizes: number[] = [];
  let bytes = 0;
  /** The size of the next row, where the driver announced it and waits with it, and whether a read has said it. */
  let next: { readonly bytes: number; readonly told: boolean } | undefined;
  /** Whether the driver was made to wait, which it is while the queue is full and the result has not ended. */
  let paused = false;
  let ended = false;
  let kept = true;
  let failure: { readonly error: unknown } | undefined;
  /** Whether a call threw the failure. */
  let told = false;
  let waiting: (() => void)[] = [];

  /** Makes the driver wait where it does not, and has every waiting call look at the queue again. */
  function hold(): void {
    // Said first: what the driver hands over within its `pause` finds a queue that waits already.
    const waited = paused;
    paused = true;
    if (!waited) flow.pause();
    wake();
  }

  /** Lets the driver go on where it was made to wait. */
  function letGo(): void {
    next = undefined;
    if (!paused) return;
    paused = false;
    flow.resume();
  }

  /** The rows held that take `atMost` bytes together, one at least where there is any, which are held no more. */
  function taken(atMost = Number.POSITIVE_INFINITY): (readonly unknown[])[] {
    let count = 0;
    let size = 0;
    for (; count < rows.length && (count === 0 || size + sizes[count]! <= atMost); count += 1) size += sizes[count]!;
    const held = rows.slice(0, count);
    rows = rows.slice(count);
    sizes = sizes.slice(count);
    bytes -= size;
    return held;
  }

  /** Has every waiting call look at the queue again. */
  function wake(): void {
    const woken = waiting;
    waiting = [];
    for (const look of woken) look();
  }

  /**
   * What `take` answers once `ready` answers true, or the result's failure. The two run in one step: a failure that
   * comes right after the look is not one that this call has to tell.
   */
  async function once<Taken>(ready: () => boolean, take: () => Taken): Promise<Taken> {
    for (;;) {
      if (failure !== undefined) {
        told = true;
        throw failure.error;
      }
      if (ready()) return take();
      // oxlint-disable-next-line no-await-in-loop -- each turn waits for the driver's next step.
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
  }
  const nothing = (): void => {};

  return Object.freeze({
    get ended() {
      return ended;
    },
    push(row: readonly unknown[], size: number): void {
      if (!kept) return;
      next = undefined;
      rows.push(row);
      sizes.push(size);
      bytes += size;
      if (bytes >= ROW_QUEUE_BYTES || rows.length >= ROW_QUEUE_ROWS) hold();
    },
    announce(size: number): void {
      if (!kept) return;
      next = { bytes: size, told: false };
      hold();
    },
    end(): void {
      ended = true;
      letGo();
      wake();
    },
    fail(error: unknown): void {
      failure = { error };
      kept = false;
      taken();
      letGo();
      wake();
    },
    filled: () => once(() => paused || ended, nothing),
    async read(atMost?: number): Promise<RowBatch> {
      if (next?.told === true) letGo();
      return once(
        () => paused || ended,
        () => {
          const held = taken(atMost);
          if (rows.length > 0) return { rows: held, done: false };
          if (next !== undefined) {
            next = { ...next, told: true };
            return { rows: held, done: false, nextRowBytes: next.bytes };
          }
          // Read before the driver goes on: what it hands over within that is the next read's.
          const batch = { rows: held, done: ended };
          letGo();
          return batch;
        },
      );
    },
    async discard(): Promise<void> {
      kept = false;
      taken();
      letGo();
      if (!told) await once(() => ended, nothing);
    },
  });
}
