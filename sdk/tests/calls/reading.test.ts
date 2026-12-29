/**
 * A result read as it is asked for: the source over a reader, and the queue of a driver that pushes its rows.
 *
 * The drivers here are plain functions a test calls, so a test decides when a row arrives; none waits on a timer.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  BATCH_MAX_BYTES,
  type BatchLimit,
  type CallContext,
  type Column,
  encodedRowBytes,
  PAGE_MAX_BYTES,
  pumpPage,
  pumpRows,
  readerSource,
  type ResultSource,
  CONNECTION_REUSE_MAX_BYTES,
  ROW_QUEUE_BYTES,
  ROW_QUEUE_ROWS,
  type RowBatch,
  type RowQueue,
  type RowReader,
  rowQueue,
  type SourceEnd,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";

const ONE: readonly Column[] = Object.freeze([{ name: "v" }]);

/** A one-cell row whose encoded JSON text, `["..."]`, is exactly `bytes` long. */
function rowOf(bytes: number): unknown[] {
  return ["x".repeat(bytes - 4)];
}

function limitOf(maxRows: number, maxBytes: number): BatchLimit {
  return { maxRows, maxBytes, measure: encodedRowBytes };
}

/** A call context that is live for an hour: its deadline far ahead, its signal never aborted. */
function live(): Pick<CallContext, "deadline" | "signal"> {
  return { deadline: Date.now() + 3_600_000, signal: new AbortController().signal };
}

/** What `call` rejected with, or `undefined`. */
async function thrownBy(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** A reader that answers `parts` one by one, the last of them done, counting its reads and its closes. */
function reader(...parts: unknown[][][]): RowReader & { reads: number; closes: number } {
  const made = {
    reads: 0,
    closes: 0,
    async read(): Promise<RowBatch> {
      made.reads += 1;
      return { rows: parts[made.reads - 1]!, done: made.reads === parts.length };
    },
    async close(): Promise<void> {
      made.closes += 1;
    },
  };
  return made;
}

describe("readerSource", () => {
  test("it answers the reader's rows cut to each pull, and reads again only when it holds none", async () => {
    const parts = [
      [[1], [2], [3], [4], [5]],
      [[6], [7]],
    ];
    const from = reader(...parts);
    const source = readerSource(ONE, from);

    const byRows = [await source.next(limitOf(2, 1000)), await source.next(limitOf(2, 1000))];
    expect(byRows).toEqual([
      { rows: [[1], [2]], done: false },
      { rows: [[3], [4]], done: false },
    ]);
    expect(from.reads).toBe(1);
    // What is held is answered at once, without waiting for the reader's next rows.
    expect(await source.next(limitOf(10, 1000))).toEqual({ rows: [[5]], done: false });
    expect(from.reads).toBe(1);
    expect(await source.next(limitOf(10, 1000))).toEqual({ rows: [[6], [7]], done: true });
    expect(from.reads).toBe(2);
  });

  test("a batch holds at most its limit's bytes, and a larger row comes alone", async () => {
    const rows = [rowOf(40), rowOf(40), rowOf(40), rowOf(300), rowOf(40)];
    const source = readerSource(ONE, reader(rows));

    expect(await source.next(limitOf(10, 100))).toEqual({ rows: rows.slice(0, 2), done: false });
    expect(await source.next(limitOf(10, 100))).toEqual({ rows: rows.slice(2, 3), done: false });
    expect(await source.next(limitOf(10, 100))).toEqual({ rows: rows.slice(3, 4), done: false });
    expect(await source.next(limitOf(10, 40))).toEqual({ rows: rows.slice(4), done: true });
  });

  test("the columns a read adds come with the first batch of its rows", async () => {
    const added = [{ name: "later" }];
    const batches: RowBatch[] = [
      { rows: [[1]], done: false },
      {
        rows: [
          [2, "a"],
          [3, "b"],
          [4, "c"],
        ],
        done: false,
        newColumns: added,
      },
      { rows: [[5, "d"]], done: true },
    ];
    const source = readerSource(ONE, { read: async () => batches.shift()!, close: async () => {} });

    const pulled = [];
    // oxlint-disable-next-line no-await-in-loop -- one pull at a time, as a host pulls.
    for (let pull = 0; pull < 4; pull += 1) pulled.push(await source.next(limitOf(2, 1000)));
    expect(pulled).toEqual([
      { rows: [[1]], done: false },
      {
        rows: [
          [2, "a"],
          [3, "b"],
        ],
        done: false,
        newColumns: added,
      },
      { rows: [[4, "c"]], done: false },
      { rows: [[5, "d"]], done: true },
    ]);
  });

  describe("over a reader that says the size of a row before it reads it", () => {
    /** What `pulls` pulls of at most two rows answer, by a host that reads such a size where `readsNextRowBytes`. */
    async function pulledFrom(pulls: number, readsNextRowBytes: boolean): Promise<RowBatch[]> {
      const batches: RowBatch[] = [
        { rows: [[1], [2], [3]], done: false, nextRowBytes: 5_000_000 },
        { rows: [["large"]], done: false, nextRowBytes: 7_000_000 },
        { rows: [], done: false, nextRowBytes: 9_000_000 },
        { rows: [["last"]], done: true },
      ];
      const source = readerSource(ONE, { read: async () => batches.shift()!, close: async () => {} });
      const limit = { ...limitOf(2, 1000), ...(readsNextRowBytes && { readsNextRowBytes }) };
      const pulled = [];
      // oxlint-disable-next-line no-await-in-loop -- one pull at a time, as a host pulls.
      for (let pull = 0; pull < pulls; pull += 1) pulled.push(await source.next(limit));
      return pulled;
    }

    test("the size comes with the last row before it, or alone", async () => {
      expect(await pulledFrom(5, true)).toEqual([
        { rows: [[1], [2]], done: false },
        { rows: [[3]], done: false, nextRowBytes: 5_000_000 },
        { rows: [["large"]], done: false, nextRowBytes: 7_000_000 },
        { rows: [], done: false, nextRowBytes: 9_000_000 },
        { rows: [["last"]], done: true },
      ]);
    });

    test("a host that does not read it is answered the rows alone, and no batch without one", async () => {
      expect(await pulledFrom(4, false)).toEqual([
        { rows: [[1], [2]], done: false },
        { rows: [[3]], done: false },
        { rows: [["large"]], done: false },
        { rows: [["last"]], done: true },
      ]);
    });
  });

  test("a result with no row is done at its first pull", async () => {
    expect(await readerSource(ONE, reader([])).next(limitOf(10, 100))).toEqual({ rows: [], done: true });
  });

  test("it states what it is given and no member it is not", () => {
    const texts = [{ row: 0, column: 0, text: "{}" }];
    const plain = readerSource(ONE, reader([]));
    const members = { rowCount: 7, sparseRows: true, runsWhole: true, jsonTexts: texts } as const;
    const stated = readerSource(ONE, reader([]), members);

    expect(plain.columns).toBe(ONE);
    expect(Object.keys(members).filter((name) => name in plain)).toEqual([]);
    expect(stated).toMatchObject(members);
    expect(Object.isFrozen(stated)).toBe(true);
  });

  test("it keeps none of the rows it answered, neither before the next pull nor while that one waits", async () => {
    const answered: WeakRef<object>[] = [];
    // Held, as a connection holds whoever waits for it.
    const held: unknown[] = [];
    const answerOne = async (pullsOn: boolean): Promise<void> => {
      const reads = [Promise.resolve({ rows: [[{}]], done: false }), new Promise<RowBatch>((last) => held.push(last))];
      const source = readerSource(ONE, { read: () => reads.shift()!, close: async () => {} });
      const { rows } = await source.next(limitOf(10, 1000));
      answered.push(new WeakRef(rows[0]!));
      held.push(source);
      if (pullsOn) void source.next(limitOf(10, 1000));
    };
    for (let source = 0; source < 100; source += 1) await answerOne(source % 2 === 0);
    await Bun.sleep(0);
    Bun.gc(true);

    // The collector may take a few of them for used, those the last calls worked on.
    expect(answered.filter((row) => row.deref() !== undefined).length).toBeLessThan(10);
    expect(held).toHaveLength(200);
  });

  test("nor of a read of which it holds the rest", async () => {
    const answered: WeakRef<object>[] = [];
    const held: unknown[] = [];
    const answerMost = async (): Promise<void> => {
      const read = async (): Promise<RowBatch> => ({ rows: Array.from({ length: 10 }, () => [{}]), done: true });
      const source = readerSource(ONE, { read, close: async () => {} });
      const { rows } = await source.next(limitOf(9, 1000));
      for (const row of rows) answered.push(new WeakRef(row));
      held.push(source);
    };
    for (let source = 0; source < 100; source += 1) await answerMost();
    await Bun.sleep(0);
    Bun.gc(true);

    expect(answered).toHaveLength(900);
    expect(answered.filter((row) => row.deref() !== undefined).length).toBeLessThan(90);
    expect(held).toHaveLength(100);
  });

  test("a pull after the last batch reads nothing more, and is done", async () => {
    const from = reader([[1], [2]]);
    const source = readerSource(ONE, from);
    expect(await source.next(limitOf(2, 1000))).toEqual({ rows: [[1], [2]], done: true });
    expect(await source.next(limitOf(2, 1000))).toEqual({ rows: [], done: true });
    expect(from.reads).toBe(1);
  });

  test("its close says an end of a reader that has nothing to say, since its rows were still coming", async () => {
    const source = readerSource(ONE, reader([[1]]));

    const page = await pumpPage(
      source,
      { maxRows: 1, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
      live(),
    );

    expect(page.sourceEnd).toEqual({});
  });

  describe("over a reader that says which columns have a row's documents as their text", () => {
    const COLUMNS: readonly Column[] = [{ name: "id" }, { name: "doc" }, { name: "tags" }];
    /** A reader of `rows`, two at a read; those from the third on have texts in the columns after the first. */
    const texts = (rows: readonly (readonly unknown[])[], end?: SourceEnd): RowReader => {
      const textPlaces = new Set<number>();
      let at = 0;
      return {
        textPlaces,
        async read() {
          at += 2;
          if (at > 2) for (const place of [1, 2]) textPlaces.add(place);
          return { rows: rows.slice(at - 2, at), done: at >= rows.length };
        },
        close: async () => end,
      };
    };
    const ROWS = [
      [1, { a: 1 }, null],
      [2, "a text of its own", []],
      [3, { a: 1 }, [1]],
      [4, '{"a":2}', null],
      [5, null, "[2]"],
    ];

    test.each([
      { rows: 2, says: undefined },
      // Read with the one after it, which has a text and is not on the page.
      { rows: 3, says: undefined },
      { rows: 4, says: ["doc"] },
      { rows: 5, says: ["doc", "tags"] },
    ])("its end says it of the rows it answered: $rows of them", async ({ rows, says }) => {
      const page = await pumpPage(
        readerSource(COLUMNS, texts(ROWS)),
        { maxRows: rows, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
        live(),
      );
      expect(page.rows).toHaveLength(rows);
      expect(page.sourceEnd).toEqual(says === undefined ? {} : { warnings: [staysTextWarning(says)] });
    });

    test("it says it after what the reader says, and once", async () => {
      const source = readerSource(COLUMNS, texts(ROWS, { rowCount: 5, warnings: [{ message: "Read twice." }] }));
      while (!(await source.next(limitOf(1, BATCH_MAX_BYTES))).done);
      expect(await source.close()).toEqual({
        rowCount: 5,
        warnings: [{ message: "Read twice." }, staysTextWarning(["doc", "tags"])],
      });
    });

    test("a column that a read added is named too", async () => {
      const parts: RowBatch[] = [
        { rows: [[1]], done: false },
        { rows: [[2, "[1]"]], newColumns: [{ name: "more" }], done: true },
      ];
      const textPlaces = new Set<number>([1]);
      const source = readerSource(ONE, { textPlaces, read: async () => parts.shift()!, close: async () => {} });
      while (!(await source.next(limitOf(1, BATCH_MAX_BYTES))).done);
      expect(await source.close()).toEqual({ warnings: [staysTextWarning(["more"])] });
    });

    test("a read may add more columns than a call takes arguments", async () => {
      const newColumns = Array.from({ length: 1_000_000 }, (_, at) => ({ name: `c${at}` }));
      const row = [1, ...newColumns.map(({ name }) => (name === "c999999" ? "[1]" : null))];
      const reads = { read: async () => ({ rows: [row], newColumns, done: true }), close: async () => {} };
      const source = readerSource(ONE, { textPlaces: new Set([1_000_000]), ...reads });
      expect((await source.next(limitOf(1, BATCH_MAX_BYTES))).done).toBe(true);
      expect(await source.close()).toEqual({ warnings: [staysTextWarning(["c999999"])] });
    });
  });

  test("its close is the reader's, once, with what the reader said, and it answers no batch after it", async () => {
    const said = { warnings: [{ message: randomUUID() }] };
    let closes = 0;
    const source = readerSource(ONE, {
      read: async () => ({ rows: [[1], [2]], done: false }),
      close: async () => {
        closes += 1;
        return said;
      },
    });
    await source.next(limitOf(1, 100));

    expect(await source.close()).toBe(said);
    expect(closes).toBe(1);
    const error = await thrownBy(() => source.next(limitOf(1, 100)));
    expect((error as Error).message).toBe("The result source was closed, so it answers no more batches.");
  });

  test("the reader's failure is the pull's", async () => {
    const failure = new Error(randomUUID());
    const source = readerSource(ONE, { read: () => Promise.reject(failure), close: async () => {} });

    expect(await thrownBy(() => source.next(limitOf(1, 100)))).toBe(failure);
  });
});

interface Driven {
  readonly queue: RowQueue;
  readonly calls: string[];
}

/** A queue whose flow records its calls. */
function driven(): Driven {
  const calls: string[] = [];
  return { queue: rowQueue({ pause: () => calls.push("pause"), resume: () => calls.push("resume") }), calls };
}

/** The source over the rows of `queue`, whose close reads the statement to its end and keeps nothing. */
function sourceOver(queue: RowQueue): ResultSource {
  return readerSource(ONE, { read: () => queue.read(), close: () => queue.discard() });
}

/** Whether `promise` has settled, read once every reaction already due has run. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  promise.then(
    () => (done = true),
    () => (done = true),
  );
  await new Promise((resolve) => setImmediate(resolve));
  return done;
}

describe("rowQueue", () => {
  test("it holds a quarter of a batch or ten thousand rows before it pauses the driver", () => {
    expect(ROW_QUEUE_BYTES).toBe(BATCH_MAX_BYTES / 4);
    expect(ROW_QUEUE_ROWS).toBe(10_000);
    expect(CONNECTION_REUSE_MAX_BYTES).toBe(4 * BATCH_MAX_BYTES);

    const byBytes = driven();
    byBytes.queue.push([1], ROW_QUEUE_BYTES - 1);
    expect(byBytes.calls).toEqual([]);
    byBytes.queue.push([2], 1);
    expect(byBytes.calls).toEqual(["pause"]);

    const byRows = driven();
    for (let row = 1; row < ROW_QUEUE_ROWS; row += 1) byRows.queue.push([row], 0);
    expect(byRows.calls).toEqual([]);
    byRows.queue.push([ROW_QUEUE_ROWS], 0);
    expect(byRows.calls).toEqual(["pause"]);
  });

  test("a full queue is read whole, rows that were already on their way included, and lets the driver go on", async () => {
    const { queue, calls } = driven();
    queue.push([1], ROW_QUEUE_BYTES);
    queue.push([2], 10);
    expect(calls).toEqual(["pause"]);

    expect(await queue.read()).toEqual({ rows: [[1], [2]], done: false });
    expect(calls).toEqual(["pause", "resume"]);

    const next = queue.read();
    queue.push([3], 1);
    expect(await settled(next)).toBe(false);
    queue.end();
    expect(await next).toEqual({ rows: [[3]], done: true });
    expect(calls).toEqual(["pause", "resume"]);
  });

  test("a read that says how much it takes is answered no more, one row at least, and the last lets the driver go on", async () => {
    const { queue, calls } = driven();
    queue.push([1], 40);
    queue.push([2], 60);
    queue.push([3], ROW_QUEUE_BYTES);
    queue.push([4], 1);

    expect(await queue.read(100)).toEqual({ rows: [[1], [2]], done: false });
    // Larger than what the read takes, and alone.
    expect(await queue.read(100)).toEqual({ rows: [[3]], done: false });
    expect(calls).toEqual(["pause"]);
    expect(await queue.read(100)).toEqual({ rows: [[4]], done: false });
    expect(calls).toEqual(["pause", "resume"]);

    // What was taken counts no more: the queue is full once it holds as much again.
    queue.push([5], ROW_QUEUE_BYTES - 1);
    expect(calls).toEqual(["pause", "resume"]);
    queue.push([6], 1);
    expect(calls).toEqual(["pause", "resume", "pause"]);
    expect(await queue.read()).toEqual({ rows: [[5], [6]], done: false });
  });

  test("a result that ended is done with its last rows, and an announced row is told with them", async () => {
    const ended = driven().queue;
    for (const row of [1, 2, 3]) ended.push([row], 50);
    ended.end();
    expect(await ended.read(100)).toEqual({ rows: [[1], [2]], done: false });
    expect(await ended.read(100)).toEqual({ rows: [[3]], done: true });

    const { queue, calls } = driven();
    for (const row of [1, 2, 3]) queue.push([row], 50);
    queue.announce(30_000_000);
    expect(await queue.read(100)).toEqual({ rows: [[1], [2]], done: false });
    expect(await queue.read(100)).toEqual({ rows: [[3]], done: false, nextRowBytes: 30_000_000 });
    expect(calls).toEqual(["pause"]);
    const next = queue.read(100);
    queue.push(["large"], 30_000_000);
    expect(await next).toEqual({ rows: [["large"]], done: false });
  });

  test("rows and an end that a driver hands over as it is let go on are left to the next read", async () => {
    const late: (() => void)[] = [];
    // A driver that parsed more of the answer before it waited, and hands that over within its `resume`.
    const queue = rowQueue({ pause: () => {}, resume: () => late.shift()?.() });
    late.push(() => {
      queue.push([2], 1);
      queue.push([3], ROW_QUEUE_BYTES);
    });
    late.push(() => {
      queue.push([4], 1);
      queue.end();
    });
    queue.push([1], ROW_QUEUE_BYTES);

    expect(await queue.read()).toEqual({ rows: [[1]], done: false });
    expect(await queue.read()).toEqual({ rows: [[2], [3]], done: false });
    expect(await queue.read()).toEqual({ rows: [[4]], done: true });
  });

  test("a driver that hands over a row, its end or a failure as it is told to wait is made to wait and let go on once", async () => {
    const failure = new Error(randomUUID());
    const handingOver = async (late: (queue: RowQueue) => void): Promise<string[]> => {
      const calls: string[] = [];
      const queue: RowQueue = rowQueue({
        pause: () => {
          if (calls.push("pause") === 1) late(queue);
        },
        resume: () => calls.push("resume"),
      });
      queue.push([1], ROW_QUEUE_BYTES);
      await thrownBy(() => queue.read());
      return calls;
    };

    expect(await handingOver((queue) => queue.push([2], 1))).toEqual(["pause", "resume"]);
    expect(await handingOver((queue) => queue.end())).toEqual(["pause", "resume"]);
    expect(await handingOver((queue) => queue.fail(failure))).toEqual(["pause", "resume"]);
  });

  test("a row announced is told with the rows before it, and the driver goes on once the next read asks for it", async () => {
    const { queue, calls } = driven();
    queue.push([1], 5);
    queue.push([2], 5);
    const waiting = queue.filled();
    expect(await settled(waiting)).toBe(false);
    queue.announce(30_000_000);
    await waiting;
    expect(queue.ended).toBe(false);
    expect(calls).toEqual(["pause"]);

    expect(await queue.read()).toEqual({ rows: [[1], [2]], done: false, nextRowBytes: 30_000_000 });
    // Nobody asked for the row yet.
    expect(calls).toEqual(["pause"]);

    const next = queue.read();
    expect(calls).toEqual(["pause", "resume"]);
    queue.push(["large"], 30_000_000);
    expect(await next).toEqual({ rows: [["large"]], done: false });
    expect(calls).toEqual(["pause", "resume", "pause", "resume"]);
  });

  test("a row announced while the driver waits already, or before any other, is told alone", async () => {
    const full = driven();
    full.queue.push([1], ROW_QUEUE_BYTES);
    // Its size was on its way when the driver was told to wait.
    full.queue.announce(2_000_000);
    expect(full.calls).toEqual(["pause"]);
    expect(await full.queue.read()).toEqual({ rows: [[1]], done: false, nextRowBytes: 2_000_000 });
    expect(full.calls).toEqual(["pause"]);

    const first = driven();
    first.queue.announce(2_000_000);
    await first.queue.filled();
    expect(await first.queue.read()).toEqual({ rows: [], done: false, nextRowBytes: 2_000_000 });
    const next = first.queue.read();
    first.queue.push(["large"], 2_000_000);
    first.queue.end();
    expect(await next).toEqual({ rows: [["large"]], done: true });
    expect(first.calls).toEqual(["pause", "resume", "pause", "resume"]);
  });

  test("a row that comes though nobody asked for it is read as any other", async () => {
    const { queue, calls } = driven();
    queue.push([1], 5);
    queue.announce(2_000_000);
    // A driver that cannot wait with a row whose size it knows.
    queue.push(["large"], 2_000_000);
    expect(await queue.read()).toEqual({ rows: [[1], ["large"]], done: false });
    expect(calls).toEqual(["pause", "resume"]);

    const told = driven();
    told.queue.announce(2_000_000);
    expect(await told.queue.read()).toEqual({ rows: [], done: false, nextRowBytes: 2_000_000 });
    told.queue.push(["large"], 2_000_000);
    expect(await told.queue.read()).toEqual({ rows: [["large"]], done: false });
  });

  test("a result that ends, fails or is dropped before an announced row was read lets the driver go on", async () => {
    const failure = new Error(randomUUID());
    const ending = driven();
    ending.queue.announce(2_000_000);
    ending.queue.end();
    expect(ending.calls).toEqual(["pause", "resume"]);
    expect(await ending.queue.read()).toEqual({ rows: [], done: true });

    const failing = driven();
    failing.queue.announce(2_000_000);
    await failing.queue.read();
    failing.queue.fail(failure);
    expect(failing.calls).toEqual(["pause", "resume"]);
    expect(await thrownBy(() => failing.queue.read())).toBe(failure);

    const dropped = driven();
    dropped.queue.announce(2_000_000);
    await dropped.queue.read();
    const gone = dropped.queue.discard();
    expect(dropped.calls).toEqual(["pause", "resume"]);
    // Nobody will read a row any more, so nothing makes the driver wait with one.
    dropped.queue.push(["large"], 2_000_000);
    dropped.queue.announce(3_000_000);
    expect(dropped.calls).toEqual(["pause", "resume"]);
    dropped.queue.end();
    await gone;
  });

  test("filled settles once the queue is full or the result ended, and says which", async () => {
    const full = driven().queue;
    const waiting = full.filled();
    full.push([1], 5);
    expect(await settled(waiting)).toBe(false);
    full.push([2], ROW_QUEUE_BYTES);
    await waiting;
    expect(full.ended).toBe(false);

    const short = driven().queue;
    short.push([1], 5);
    short.end();
    await short.filled();
    expect(short.ended).toBe(true);
    // Asking again takes nothing away.
    await short.filled();
    expect(await short.read()).toEqual({ rows: [[1]], done: true });
  });

  test("a failure is the answer to whoever waits, and to every call after it", async () => {
    const failure = new Error(randomUUID());
    const before = driven().queue;
    const waiting = before.filled();
    before.push([1], 5);
    before.fail(failure);
    expect(await thrownBy(() => waiting)).toBe(failure);
    expect(await thrownBy(() => before.filled())).toBe(failure);
    expect(await thrownBy(() => before.read())).toBe(failure);

    const after = driven().queue;
    after.push([1], ROW_QUEUE_BYTES);
    expect(await after.read()).toEqual({ rows: [[1]], done: false });
    after.fail(failure);
    expect(await thrownBy(() => after.read())).toBe(failure);
  });

  test.each([0, 1, 2, 3])(
    "a failure %d microtasks after the row that filled the queue is told as itself",
    async (turns) => {
      const failure = new Error(randomUUID());
      const { queue } = driven();
      const reading = queue.read();
      queue.push([1], ROW_QUEUE_BYTES);
      // oxlint-disable-next-line no-await-in-loop -- each turn is one microtask.
      for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
      queue.fail(failure);

      // The rows were read before the failure or are dropped with it: never a batch that holds none and is not done.
      if (turns > 0) expect(await reading).toEqual({ rows: [[1]], done: false });
      else expect(await thrownBy(() => reading)).toBe(failure);
      expect(await thrownBy(() => queue.read())).toBe(failure);
    },
  );

  test("a result that ends or fails while its driver waits lets the driver go on, for its next statement", async () => {
    const ending = driven();
    ending.queue.push([1], ROW_QUEUE_BYTES);
    ending.queue.end();
    expect(ending.calls).toEqual(["pause", "resume"]);
    expect(await ending.queue.read()).toEqual({ rows: [[1]], done: true });
    expect(ending.calls).toEqual(["pause", "resume"]);

    const failing = driven();
    failing.queue.push([1], ROW_QUEUE_BYTES);
    failing.queue.fail(new Error(randomUUID()));
    expect(failing.calls).toEqual(["pause", "resume"]);
  });

  test("a row that still comes after a failure is dropped, and never makes the driver wait", async () => {
    const { queue, calls } = driven();
    queue.fail(new Error(randomUUID()));
    // What a driver does whose own time limit gave a statement up that the server still answers.
    queue.push([1], ROW_QUEUE_BYTES);
    queue.push([2], ROW_QUEUE_BYTES);

    expect(calls).toEqual([]);
  });

  test("discard lets the driver go on, keeps no row and settles when the result ended", async () => {
    const { queue, calls } = driven();
    queue.push([1], ROW_QUEUE_BYTES);
    const gone = queue.discard();
    expect(calls).toEqual(["pause", "resume"]);
    queue.push([2], ROW_QUEUE_BYTES);
    queue.push([3], ROW_QUEUE_BYTES);
    // Nothing is held, so nothing makes the driver wait again.
    expect(calls).toEqual(["pause", "resume"]);
    expect(await settled(gone)).toBe(false);
    queue.end();
    await gone;
    expect(await queue.read()).toEqual({ rows: [], done: true });
  });

  test("discard of a result that ended already settles at once, and one that fails rejects", async () => {
    const ended = driven().queue;
    ended.end();
    await ended.discard();

    const failure = new Error(randomUUID());
    const failing = driven().queue;
    const gone = failing.discard();
    failing.fail(failure);
    expect(await thrownBy(() => gone)).toBe(failure);
  });

  test("discard throws a failure nobody was told of, and none that a call threw before it", async () => {
    const failure = new Error(randomUUID());
    const untold = driven().queue;
    untold.fail(failure);
    expect(await thrownBy(() => untold.discard())).toBe(failure);

    const read = driven().queue;
    read.fail(failure);
    expect(await thrownBy(() => read.read())).toBe(failure);
    await read.discard();

    const awaited = driven().queue;
    const waiting = awaited.filled();
    awaited.fail(failure);
    expect(await thrownBy(() => waiting)).toBe(failure);
    await awaited.discard();
  });
});

describe("a large result pumped as it is asked for", () => {
  /** A driver of `total` rows of `bytes` each that stops within `late` rows of a pause, as one with rows on their way does. */
  function driver(total: number, bytes: number, late: number) {
    let sent = 0;
    let paused = false;
    let held = 0;
    let most = 0;
    const row = rowOf(bytes);
    const queue = rowQueue({
      pause: () => {
        paused = true;
      },
      resume: () => {
        paused = false;
        setImmediate(send);
      },
    });
    function send(): void {
      let onTheirWay = late;
      const goesOn = (): boolean => sent < total && (!paused || onTheirWay-- > 0);
      while (goesOn()) {
        sent += 1;
        held += 1;
        most = Math.max(most, held);
        queue.push(row, bytes);
      }
      if (sent === total) queue.end();
    }
    setImmediate(send);
    return {
      source: sourceOver(queue),
      take: (rows: readonly unknown[]) => {
        held -= rows.length;
      },
      sent: () => sent,
      most: () => most,
    };
  }

  test("the rows held never pass the queue and what was on its way", async () => {
    const wire = driver(100_000, 200, 50);
    let taken = 0;
    const pumped = await pumpRows(
      wire.source,
      { maxRows: Number.MAX_SAFE_INTEGER, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
      live(),
      (rows) => {
        taken += rows.length;
        wire.take(rows);
      },
    );

    expect(pumped).toEqual({ rows: 100_000, bytes: 100_000 * 200, end: "done", sourceEnd: {} });
    expect(taken).toBe(100_000);
    expect(wire.most()).toBeLessThanOrEqual(Math.ceil(ROW_QUEUE_BYTES / 200) + 50);
  });

  test("a result that fails while it is read fails its page with its own error, once", async () => {
    const failure = new Error(randomUUID());
    const { queue } = driven();
    queue.push([1], ROW_QUEUE_BYTES);
    const page = pumpPage(
      sourceOver(queue),
      { maxRows: 10, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
      live(),
    );
    setImmediate(() => queue.fail(failure));

    // Not an AggregateError of the pull's failure and the close's, in which the host would lose what the engine said.
    expect(await thrownBy(() => page)).toBe(failure);
  });

  test("a page that is full first ends the result with its close, and the driver sends the rest to nobody", async () => {
    const wire = driver(50_000, 200, 50);
    const page = await pumpPage(
      wire.source,
      { maxRows: 10, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
      live(),
    );

    expect(page.end).toBe("row-limit");
    expect(page.rows.length).toBe(10);
    expect(wire.sent()).toBe(50_000);
  });
});
