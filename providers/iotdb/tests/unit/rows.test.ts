/** The page an editor asked for, read from blocks of any size, how much is asked for at once, and what the end says. */
import { describe, expect, test } from "bun:test";
import { encodedRowBytes, type PageBound, type RowBatch } from "@libredb/provider-sdk/calls";
import { ConnectionLostError, IotdbError } from "../../src/errors";
import { columnsOf, fetchSizes, rowsOf } from "../../src/rows";
import type { HeadColumn, Part } from "../../src/session";
import { encodeBlock } from "../helpers/wire";

const INT: HeadColumn = { name: "n", type: "INT32", place: 0 };
/** A part by the rows of its blocks. */
type Blocks = readonly (readonly (readonly unknown[])[])[];

async function start(
  parts: readonly (Blocks | Error)[],
  page: PageBound = { limit: 500, offset: 0 },
  columns: readonly HeadColumn[] = [INT],
) {
  const left = [...parts];
  const state: { asked: number[]; closed: boolean[] } = { asked: [], closed: [] };
  const next = (): Part => {
    const part = left.shift();
    if (part instanceof Error) throw part;
    return { blocks: (part ?? []).map((rows) => encodeBlock(columns, rows)), more: left.length > 0 };
  };
  const source = await rowsOf({
    head: { id: BigInt(1), statement: "select n", columns, first: next() },
    part: async (fetchSize) => {
      state.asked.push(fetchSize);
      return next();
    },
    precision: "ms",
    page,
    closed: (unread) => state.closed.push(unread),
  });
  const pull = (maxRows = 1_000): Promise<RowBatch> =>
    source.next({ maxRows, maxBytes: 1_048_576, measure: encodedRowBytes });
  const all = async (maxRows?: number) => {
    const rows: unknown[] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull at a time.
      const batch = await pull(maxRows);
      rows.push(...batch.rows.map(([first]) => first));
      ({ done } = batch);
    }
    return { rows, end: await source.close() };
  };
  return { source, state, pull, all };
}

const PARTS: readonly Blocks[] = [[[[1], [2], [3]], []], [], [[[4]], [[5], [6]]]];

describe("a page", () => {
  test.each<readonly [number, number, readonly number[]]>([
    [500, 0, [1, 2, 3, 4, 5, 6]],
    [2, 0, [1, 2]],
    [2, 2, [3, 4]],
    [3, 3, [4, 5, 6]],
    [2, 5, [6]],
    [2, 6, []],
    [2, 100, []],
    [0, 0, []],
  ])("of %i rows behind %i", async (limit, offset, expected) => {
    for (const maxRows of [1, 1_000]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const { all, state } = await start(PARTS, { limit, offset });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await all(maxRows)).rows).toEqual([...expected]);
      expect(state.closed).toHaveLength(1);
    }
  });

  test("asks for no part behind its last row, and says that the server still holds some", async () => {
    const { all, state } = await start(PARTS, { limit: 3, offset: 0 });
    await all();
    expect(state).toEqual({ asked: [], closed: [true] });
    const none = await start([[], ...PARTS], { limit: 0, offset: 0 });
    await none.all();
    expect(none.state).toEqual({ asked: [], closed: [true] });
  });

  test("is over for the server once the last part came, before its rows are read", async () => {
    const { pull, state, source } = await start([[[[1], [2], [3]]]]);
    expect(state.closed).toEqual([false]);
    expect((await pull(1)).rows).toEqual([[1]]);
    await source.close();
    expect(state.closed).toEqual([false]);
  });

  test("without a bound is the whole result, counted at its end; a part of it is not counted", async () => {
    const endOf = async (page: PageBound, parts = PARTS) => (await (await start(parts, page)).all()).end;
    expect(await endOf({ unlimited: true })).toEqual({ rowCount: 6 });
    expect((await endOf({ limit: 2, offset: 0 }))?.rowCount).toBeUndefined();
    expect((await endOf({ limit: 500, offset: 2 }))?.rowCount).toBeUndefined();
    expect(await endOf({ limit: 500, offset: 0 }, [[]])).toEqual({ rowCount: 0 });
  });

  test("of large rows is built in parts", async () => {
    const rows = Array.from({ length: 200 }, () => ["x".repeat(60_000)]);
    const { all, source } = await start([[rows]], { limit: 200, offset: 0 }, [{ ...INT, type: "TEXT" }]);
    // As many as hold about 1 MiB, however many the host would take.
    const batch = await source.next({ maxRows: 200, maxBytes: Number.POSITIVE_INFINITY, measure: () => 1 });
    expect(batch.rows).toHaveLength(18);
    expect((await all()).rows).toHaveLength(182);
  });
});

describe("the rows a part is asked for", () => {
  test("grow twofold at the most, up to a hundred", () => {
    const next = fetchSizes();
    expect(Array.from({ length: 9 }, () => next(8))).toEqual([2, 4, 8, 16, 32, 64, 100, 100, 100]);
  });

  test("follow the widest row there was, so narrow ones behind it do not raise them", () => {
    const next = fetchSizes();
    expect([next(8), next(8), next(8), next(300_000), next(8), next(8)]).toEqual([2, 4, 8, 3, 3, 3]);
    expect(next(5_000_000)).toBe(1);
    expect(next(8)).toBe(1);
  });

  test("are what the reading of a result asks for", async () => {
    const wide = "x".repeat(400_000);
    const parts = [[["a"]], [["b"]], [[wide], ["c"]], [["d"]], [["e"]]].map((rows) => [rows]);
    const { all, state } = await start(parts, undefined, [{ ...INT, type: "TEXT" }]);
    expect((await all()).rows).toHaveLength(6);
    expect(state.asked).toEqual([2, 4, 2, 2]);
  });
});

describe("a reading that ends early", () => {
  test("is a failure that says rows are missing, and holds nothing on the server", async () => {
    for (const [error, told] of [
      [new ConnectionLostError(), "The connection broke off before the result's end, so the rows shown are not all."],
      [new IotdbError("query", "own words"), "own words"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const { pull, source, state } = await start([[[[1]]], error]);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await pull(1)).rows).toEqual([[1]]);
      await expect(pull()).rejects.toThrow(told);
      expect(state.closed).toHaveLength(1);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await source.close();
      expect(state.closed).toHaveLength(1);
    }
  });

  test("ends after 100 parts in a row without a row, and not before", async () => {
    const empty = (count: number): Blocks[] => Array.from({ length: count }, () => []);
    const { all } = await start([...empty(99), [[[1]]], ...empty(99), [[[2]]]]);
    expect((await all()).rows).toEqual([1, 2]);
    await expect(start(empty(102))).rejects.toThrow("one part after another without a row");
  });
});

test("names that come again get a number of their own", () => {
  const names = (...given: string[]) => columnsOf(given.map((name) => ({ ...INT, name }))).map(({ name }) => name);
  expect(names("a", "a", "b", "a")).toEqual(["a", "a (2)", "b", "a (3)"]);
  expect(names("a", "a (2)", "a")).toEqual(["a", "a (2)", "a (3)"]);
  expect(names("a", "a", "a (2)")).toEqual(["a", "a (3)", "a (2)"]);
  const started = performance.now();
  expect(new Set(names(...Array.from({ length: 10_000 }, () => "a"))).size).toBe(10_000);
  expect(performance.now() - started).toBeLessThan(500);
});

test("a float that is no number and a type that is not known are told at the end", async () => {
  const columns = [
    { name: "f", type: "DOUBLE", place: 0 },
    { name: "g\n", type: "FLOAT", place: 1 },
    { name: "x", type: "OBJECT", place: 2 },
  ];
  const parts = [[[[Number.NaN, 1, "p"]]], [[[2, Number.NEGATIVE_INFINITY, "q"]]]];
  const { all, source } = await start(parts, undefined, columns);
  expect(source.columns.map(({ type }) => type)).toEqual(["DOUBLE", "FLOAT", "OBJECT"]);
  const { rows, end } = await all();
  expect(rows).toEqual([null, 2]);
  expect(end?.warnings).toEqual([
    { message: "x is of type OBJECT, which this package does not read, so it shows null." },
    { message: "f holds NaN or an infinity, shown as null." },
    { message: "g\\u000a holds NaN or an infinity, shown as null." },
  ]);
});
