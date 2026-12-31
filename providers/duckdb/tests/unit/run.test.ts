/**
 * What a run does with a stop, a cancel and a close that come in the middle of a call of the driver, and what it gives
 * back (src/run.ts). The real engine leaves no test the choice of that moment, so the driver here is a connection of
 * the test's own, whose calls end when the test says so. Every other case of a run is in
 * tests/integration/rows-as-asked.test.ts, on the engine.
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import { DuckDBTypeId, DuckDBVariantValue, ResultReturnType, StatementType, VARCHAR } from "@duckdb/node-api";
import { describe, expect, type Mock, mock, test } from "bun:test";
import { QueryCancelledError } from "../../src/errors";
import { DuckDBRun, type RunDriver, type RunOptions, Turns } from "../../src/run";
import { rejection } from "../helpers/served";

const DRIVER: RunDriver = {
  // A vector of the test's own reads the same through a wrapper of it.
  DuckDBDataChunk: function (vector: unknown) {
    return vector;
  } as never,
  DuckDBTypeId,
  DuckDBVariantValue,
  JsonDuckDBValueConverter: (value) => value as never,
  ResultReturnType,
  StatementType,
};

/** A text that is a part of a result by itself. */
const LARGE = "x".repeat(200_000);

/** A vector of one row, whose one value is `text`. */
const vectorOf = (text: string) => ({
  rowCount: 1,
  columnCount: 1,
  getColumnVector: () => ({ type: VARCHAR, getItem: () => text }),
  reset: mock(() => {}),
  get chunk() {
    return this;
  },
});

/** The result of one statement: its vectors in their order, and what is awaited before the statement answers it. */
interface Answer {
  readonly vectors: readonly unknown[];
  readonly isStreaming?: boolean;
  readonly after?: Promise<void>;
  readonly type?: StatementType;
  /** What the statement fails with in place of an answer. */
  readonly failure?: Error;
}

/** A run of a text whose statements are answered with `answers`, and what it calls of its connection and its host. */
function runOf(answers: readonly Answer[], options: RunOptions = { mayStop: true }) {
  const [interrupt, closed, over] = [mock(() => {}), mock(() => {}), mock(() => {})];
  const statements = answers.map(({ vectors, isStreaming = true, after, type = StatementType.SELECT, failure }) => {
    const left = [...vectors];
    const result = {
      returnType: type === StatementType.SELECT ? ResultReturnType.QUERY_RESULT : ResultReturnType.CHANGED_ROWS,
      isStreaming,
      rowsChanged: 0,
      columnNames: () => ["v"],
      columnTypes: () => ["VARCHAR"],
      fetchChunk: async () => (await left.shift()) ?? null,
      closeSync: closed,
    };
    const stream = async () => {
      await after;
      if (failure !== undefined) throw failure;
      return result;
    };
    return { statementType: type, stream, destroySync: () => {} };
  });
  const extracted = { count: statements.length, prepare: async (index: number) => statements[index] };
  const connection = { extractStatements: async () => extracted, interrupt } as unknown as DuckDBConnection;
  const turns = new Turns();
  const failed = mock(async (_: unknown, error: unknown) => error);
  const host = { turns, work: async () => ({ connection, over }), failed };
  return { run: new DuckDBRun(host, DRIVER, "SELECT v FROM t", options), turns, interrupt, closed, over, failed };
}

/**
 * A run whose first row is read, and whose second is being fetched until the test calls `fetched`, or `ends` where there
 * is none, or `fails`. The statements after that one are answered with `after`.
 */
async function reading(options?: RunOptions, after: readonly Answer[] = []) {
  const { promise: fetching, resolve, reject } = Promise.withResolvers<unknown>();
  const made = runOf([{ vectors: [vectorOf(LARGE), fetching] }, ...after], options);
  await made.run.firstPart();
  expect((await made.run.read()).rows).toHaveLength(1);
  const read = made.run.read();
  return { ...made, read, fetched: () => resolve(vectorOf(LARGE)), ends: () => resolve(null), fails: reject };
}

/** Whether `called` is called within `ms`. */
async function isCalled(called: Mock<() => void>, ms: number): Promise<boolean> {
  const before = called.mock.calls.length;
  for (const until = Date.now() + ms; Date.now() < until;) {
    // oxlint-disable-next-line no-await-in-loop -- it looks again until then.
    await Bun.sleep(5);
    if (called.mock.calls.length > before) return true;
  }
  return false;
}

describe("a stop in the middle of a call", () => {
  const reason = new Error("the database is closed");

  test("ends the run with that call, also where its interrupt comes too late for it", async () => {
    const { run, turns, read, fetched, interrupt, over, failed } = await reading();
    const failure = rejection(read);

    run.stop(reason);
    fetched();

    expect(await failure).toBe(reason);
    expect(interrupt).toHaveBeenCalled();
    // The statement has not failed, so nobody looks into what became of its database.
    expect(failed).not.toHaveBeenCalled();
    // Whoever waits for the connection has it now, and not once the reader asks again.
    expect(turns.runs).toEqual([]);
    expect(over).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["with its interrupt fails with the reason", new Error("INTERRUPT Error: Interrupted!"), reason],
    [
      "with a failure of its own says what that was",
      new Error("TransactionContext Error: Failed to commit"),
      undefined,
    ],
  ])("that ends it %s", async (_what, error, told = error) => {
    const { run, read, fails } = await reading();
    const failure = rejection(read);

    run.stop(reason);
    fails(error);

    expect(await failure).toBe(told);
  });

  test("interrupts the call until it ends, since an interrupt that comes before the engine began is lost", async () => {
    const { run, read, fetched, interrupt } = await reading();
    const failure = rejection(read);

    run.stop(reason);

    expect(await isCalled(interrupt, 2_000)).toBe(true);
    fetched();
    await failure;
    expect(await isCalled(interrupt, 120)).toBe(false);
  });

  test("keeps its reason where a cancel follows it", async () => {
    const { run, read, fetched } = await reading();
    const failure = rejection(read);
    run.stop(reason);

    expect(run.cancel()).toBe(true);
    fetched();

    expect(await failure).toBe(reason);
  });

  test("ends a statement that had ended before it as well, which only a cancel leaves answered", async () => {
    const { promise: after, resolve: end } = Promise.withResolvers<void>();
    const { run } = runOf([{ vectors: [], isStreaming: false, after }]);
    const failure = rejection(run.firstPart());
    await Bun.sleep(1);

    run.stop(reason);
    end();

    expect(await failure).toBe(reason);
  });
});

describe("a cancel that comes as a statement answers", () => {
  /** Cancels a run of `answer` alone, `steps` turns of the queue after its statement has answered the driver. */
  async function cancelled(answer: Answer, steps: number) {
    const { promise: after, resolve: answers } = Promise.withResolvers<void>();
    const { run, turns, closed } = runOf([{ ...answer, after }]);
    const outcome = run.firstPart().then(
      () => "answered",
      (error: unknown) => error,
    );
    await Bun.sleep(1);
    // Whoever comes next has the connection once the run has closed its result, and not before.
    const closedBefore = turns.take().come.then(() => closed.mock.calls.length);

    answers();
    // oxlint-disable-next-line no-await-in-loop -- one turn after the other.
    for (let step = 0; step < steps; step += 1) await Promise.resolve();
    run.cancel();

    return { outcome: await outcome, closedBefore: await closedBefore };
  }

  const STEPS = [0, 1, 2, 3, 4, 5, 6, 7, 8];

  test.each(STEPS)("ends a query, %i turns of the queue after it", async (steps) => {
    const { outcome, closedBefore } = await cancelled({ vectors: [vectorOf(LARGE), vectorOf(LARGE)] }, steps);

    expect(outcome).toBeInstanceOf(QueryCancelledError);
    expect(closedBefore).toBe(1);
  });

  test.each(STEPS)("comes too late for a write, %i turns of the queue after it", async (steps) => {
    const write = { type: StatementType.INSERT, vectors: [], isStreaming: false };
    const { outcome, closedBefore } = await cancelled(write, steps);

    expect(outcome).toBe("answered");
    expect(closedBefore).toBe(1);
  });

  test("comes too late for a query too, once its last rows are there", async () => {
    const { run, read, ends } = await reading();

    expect(run.cancel()).toBe(true);
    ends();

    expect(await read).toEqual({ rows: [], done: true });
  });

  test("leaves out what follows a statement that ended so", async () => {
    const write = { type: StatementType.INSERT, vectors: [] };
    const { run, read, ends } = await reading({ mayStop: true }, [write]);
    const failure = rejection(read);

    run.cancel();
    ends();

    expect(await failure).toBeInstanceOf(QueryCancelledError);
    expect(run.mayHaveWritten).toBe(false);
  });
});

describe("what a text may have written", () => {
  const failure = new Error("Conversion Error");
  const query: Answer = { vectors: [] };
  const write: Answer = { vectors: [], type: StatementType.INSERT };

  test.each<[string, Answer[], RunOptions, boolean]>([
    ["is nothing where its query failed", [{ ...query, failure }], { mayStop: true }, false],
    ["is nothing where its write failed, which DuckDB undoes", [{ ...write, failure }], { mayStop: true }, false],
    ["is what a write did that ended before", [write, { ...query, failure }], { mayStop: true }, true],
    ["is what a query did that holds a write and ended before", [query, { ...query, failure }], {}, true],
  ])("%s", async (_what, answers, options, mayHaveWritten) => {
    const { run } = runOf(answers, options);
    expect(await rejection(run.firstPart())).toBe(failure);

    expect(run.mayHaveWritten).toBe(mayHaveWritten);
  });
});

describe("a close", () => {
  test("waits for a read that is under way, and interrupts nothing", async () => {
    const { run, read, fetched, interrupt, closed } = await reading();

    const closing = run.close();
    await Bun.sleep(5);
    expect(closed).not.toHaveBeenCalled();
    fetched();
    await closing;

    expect((await read).rows).toHaveLength(1);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(interrupt).not.toHaveBeenCalled();
  });

  test("states the rows of a text that has ended, whatever stops its session after that", async () => {
    const { run, read, fetched } = await reading({});
    fetched();
    await read;
    expect((await run.read()).done).toBe(true);

    run.stop(new Error("the database is closed"));

    expect(await run.close()).toEqual({ rowCount: 2 });
  });
});

test("a rollback that never had its turn takes the connection from nobody", () => {
  const turns = new Turns();
  turns.mayBegin("first");

  turns.ended("second", true);

  expect(turns.scope).toBe("first");
});

test("the values of a vector are given back once its rows are read, and each result once it ended", async () => {
  const [first, second] = [vectorOf("a"), vectorOf("b")];
  const { run, closed, over } = runOf([{ vectors: [first] }, { vectors: [second] }]);

  await run.firstPart();

  expect([first, second].map(({ reset }) => reset.mock.calls.length)).toEqual([1, 1]);
  expect(closed).toHaveBeenCalledTimes(2);
  expect(over).toHaveBeenCalledTimes(1);
});
