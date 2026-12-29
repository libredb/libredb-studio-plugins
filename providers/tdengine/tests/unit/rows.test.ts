/** The page an editor asked for, read from blocks of any size, and what a reading says at its end. */
import { describe, expect, test } from "bun:test";
import { encodedRowBytes, type PageBound, type RowBatch } from "@libredb/provider-sdk/calls";
import { ConnectionLostError, TdengineError } from "../../src/errors";
import { columnsOf, rowsOf } from "../../src/rows";
import type { HeadColumn } from "../../src/session";
import { encodeBlock } from "../helpers/blocks";

const INT: HeadColumn = { name: "n", type: 4, precision: 0, scale: 0 };

function sessionOf(columns: readonly HeadColumn[], blocks: readonly (readonly unknown[][] | Error)[]) {
  const left = [...blocks];
  const state = { asked: 0, closed: 0 };
  return {
    state,
    session: {
      async block() {
        state.asked += 1;
        const next = left.shift();
        if (next instanceof Error) throw next;
        return next === undefined ? undefined : encodeBlock(columns, next);
      },
    },
    closed: () => {
      state.closed += 1;
    },
  };
}

async function start(
  blocks: readonly (readonly unknown[][] | Error)[],
  page: PageBound = { limit: 500, offset: 0 },
  columns: readonly HeadColumn[] = [INT],
) {
  const { state, ...input } = sessionOf(columns, blocks);
  const source = await rowsOf({ ...input, head: { id: BigInt(1), columns }, page });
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

const BLOCKS = [[[1], [2], [3]], [], [[4]], [[5], [6]]];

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
      const { all, state } = await start(BLOCKS, { limit, offset });
      expect((await all(maxRows)).rows).toEqual([...expected]);
      expect(state.closed).toBe(1);
    }
  });

  test("asks for no block behind its last row", async () => {
    const { all, state } = await start(BLOCKS, { limit: 3, offset: 0 });
    await all();
    expect(state.asked).toBe(1);
  });

  test("without a bound is the whole result, counted at its end; a part is not counted", async () => {
    expect((await (await start(BLOCKS, { unlimited: true })).all()).end).toEqual({ rowCount: 6 });
    expect((await (await start(BLOCKS, { limit: 2, offset: 0 })).all()).end?.rowCount).toBeUndefined();
    expect((await (await start(BLOCKS, { limit: 500, offset: 2 })).all()).end?.rowCount).toBeUndefined();
    expect((await (await start([], { limit: 500, offset: 0 })).all()).end).toEqual({ rowCount: 0 });
  });

  test("of large rows is built in parts", async () => {
    const wide = { ...INT, type: 8 };
    const rows = Array.from({ length: 200 }, () => ["x".repeat(60_000)]);
    const { all } = await start([rows], { limit: 200, offset: 0 }, [wide]);
    expect((await all()).rows).toHaveLength(200);
  });
});

describe("a reading that ends early", () => {
  test("is a failure that says rows are missing", async () => {
    for (const [error, told] of [
      [new ConnectionLostError(), "The connection broke off before the result's end, so the rows shown are not all."],
      [new TdengineError("query", "own words"), "own words"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const { pull, source } = await start([[[1]], error]);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const rows = await pull(1);
      expect(rows.rows).toEqual([[1]]);
      await expect(pull()).rejects.toThrow(told);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await source.close();
    }
  });

  test("ends after 100 blocks in a row without a row, and not before", async () => {
    const empty = (count: number) => Array.from({ length: count }, () => []);
    expect((await (await start([...empty(99), [[1]], ...empty(99), [[2]]])).all()).rows).toEqual([1, 2]);
    await expect(start(empty(100))).rejects.toThrow("one part after another without a row");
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
    { ...INT, name: "f", type: 7 },
    { ...INT, name: "g\n", type: 6 },
  ];
  const { all } = await start([[[Number.NaN, 1]], [[2, Number.NEGATIVE_INFINITY]]], undefined, columns);
  const { rows, end } = await all();
  expect(rows).toEqual([null, 2]);
  expect(end?.warnings).toEqual([
    { message: "f holds NaN or an infinity, shown as null." },
    { message: "g\\u000a holds NaN or an infinity, shown as null." },
  ]);
  const unknown = await rowsOf({
    session: { block: () => Promise.resolve(undefined) },
    head: { id: BigInt(1), columns: [{ ...INT, name: "x", type: 99 }] },
    page: { limit: 1, offset: 0 },
    closed() {},
  });
  expect(unknown.columns).toEqual([{ name: "x" }]);
  expect((await unknown.close())?.warnings).toEqual([
    { message: "x is of type 99, which this package does not know, so it shows null." },
  ]);
});
