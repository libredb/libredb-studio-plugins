/** How a result is read: how many rows are asked for, the row of the names, short and odd rows, and where it ends. */
import { describe, expect, test } from "bun:test";
import type { PageBound } from "@libredb/provider-sdk/calls";
import type { JsonObject } from "../../src/client";
import { readResult } from "../../src/results";
import { scripted } from "../helpers/scripted";
import { rowsOf } from "../helpers/statements";

const row = (...cells: (string | null)[]) => ({
  Data: cells.map((cell) => (cell === null ? {} : { VarCharValue: cell })),
});
const column = (Name: string, Type = "varchar") => ({ Name, Type });
const answer = (columns: readonly JsonObject[], rows: readonly JsonObject[], more: JsonObject = {}) => ({
  ResultSet: { Rows: rows, ResultSetMetadata: { ColumnInfo: columns } },
  UpdateCount: 0,
  ...more,
});

async function read(pages: readonly JsonObject[], page: PageBound = { limit: 501, offset: 0 }, type = "DML") {
  let nth = 0;
  const { send, requests } = scripted({ GetQueryResults: () => pages[nth++] ?? new Error("no page is left") });
  let closed = 0;
  const source = await readResult({ send, id: "an-id", type, page, closed: () => (closed += 1) });
  return { source, requests, closed: () => closed };
}
const asked = (requests: readonly { readonly body: JsonObject }[]) => requests.map(({ body }) => body);

describe("the rows asked for", () => {
  test("are the page's own and the row of the names, and no page is asked for that the reader does not need", async () => {
    const { source, requests } = await read([answer([column("a")], [row("a"), row("1")])]);
    expect(await rowsOf(source)).toEqual([["1"]]);
    expect(asked(requests)).toEqual([{ QueryExecutionId: "an-id", MaxResults: 502 }]);
  });

  test("are the page's own alone for a statement that sends no names", async () => {
    const { source, requests } = await read([answer([column("a")], [row("a"), row("b")])], undefined, "UTILITY");
    expect(await rowsOf(source)).toEqual([["a"], ["b"]]);
    expect(asked(requests)).toEqual([{ QueryExecutionId: "an-id", MaxResults: 501 }]);
  });

  test("never pass the page's limit, whatever the server sends", async () => {
    const rows = [row("a"), row("1"), row("2"), row("3")];
    const { source } = await read([answer([column("a")], rows, { NextToken: "t" })], { limit: 2, offset: 0 });
    expect(await rowsOf(source)).toEqual([["1"], ["2"]]);
  });

  test("go on by the token, a thousand at a time and no more than are left", async () => {
    const thousand = Array.from({ length: 1_000 }, (_, at) => row(String(at)));
    const pages = [
      answer([column("a")], [row("a"), ...thousand.slice(0, 999)], { NextToken: "one" }),
      answer([column("a")], thousand, { NextToken: "two" }),
      answer([column("a")], thousand.slice(0, 2), { NextToken: "three" }),
    ];
    const { source, requests } = await read(pages, { limit: 2_001, offset: 0 });
    expect(await rowsOf(source)).toHaveLength(2_001);
    expect(asked(requests)).toEqual([
      { QueryExecutionId: "an-id", MaxResults: 1_000 },
      { QueryExecutionId: "an-id", MaxResults: 1_000, NextToken: "one" },
      { QueryExecutionId: "an-id", MaxResults: 2, NextToken: "two" },
    ]);
  });

  test("of every row are the server's most each time, to the end, past a page that holds none", async () => {
    const pages = [
      answer([column("a")], [row("a")], { NextToken: "one" }),
      answer([column("a")], [], { NextToken: "two" }),
      answer([column("a")], [row("1")]),
    ];
    const { source, requests, closed } = await read(pages, { unlimited: true });
    expect(closed()).toBe(0);
    expect(await rowsOf(source)).toEqual([["1"]]);
    expect(closed()).toBe(1);
    expect(asked(requests).map(({ MaxResults }) => MaxResults)).toEqual([1_000, 1_000, 1_000]);
  });

  test("end where the server hands the same page on again", async () => {
    const page = answer([column("a")], [row("1")], { NextToken: "again" });
    const { source } = await read([page, page, page], { unlimited: true });
    await expect(rowsOf(source)).rejects.toMatchObject({ kind: "connection" });
  });

  test("end where a hundred pages in a row hold no row, whatever their tokens", async () => {
    const empty = (nth: number) => answer([column("a")], [], { NextToken: nth % 2 === 0 ? "one" : "two" });
    const endless = await read(
      Array.from({ length: 200 }, (_, nth) => empty(nth)),
      { unlimited: true },
    );
    await expect(rowsOf(endless.source)).rejects.toMatchObject({
      kind: "connection",
      message: "Athena answered 100 pages of the result in a row without a row in them, so its reading was given up.",
    });
    expect(endless.requests).toHaveLength(100);
    const pages = Array.from({ length: 198 }, (_, nth) =>
      nth === 98 ? answer([column("a")], [row("1")], { NextToken: "x" }) : empty(nth),
    );
    const { source } = await read([...pages, answer([column("a")], [row("2")])], { unlimited: true });
    expect(await rowsOf(source)).toEqual([["1"], ["2"]]);
  });

  test("a result closed early asks for nothing more", async () => {
    const { source, requests, closed } = await read([answer([column("a")], [row("a")], { NextToken: "one" })]);
    await source.close();
    expect([requests.length, closed()]).toEqual([1, 1]);
  });
});

describe("the row of the names", () => {
  test("goes only where every cell is its column's name, and one of them alone", async () => {
    const names = [column("a"), column("b")];
    const rows = [row("a", "b"), row("a", "b"), row("1", null)];
    expect(await rowsOf((await read([answer(names, rows)])).source)).toEqual([
      ["a", "b"],
      ["1", null],
    ]);
    for (const first of [row("a", "c"), row("a"), row("a", null)]) {
      // oxlint-disable-next-line no-await-in-loop -- one row at a time, so a failure names it.
      expect(await rowsOf((await read([answer(names, [first])])).source)).toHaveLength(1);
    }
  });

  test("is compared with the names as sent, which are told apart for the reader", async () => {
    const names = [column("a"), column("a"), column("")];
    const { source } = await read([answer(names, [row("a", "a", ""), row("1", "2", "3")])]);
    expect(source.columns.map(({ name }) => name)).toEqual(["a", "a (2)", expect.any(String)]);
    expect(new Set(source.columns.map(({ name }) => name)).size).toBe(3);
    expect(await rowsOf(source)).toEqual([["1", "2", "3"]]);
  });
});

describe("the cells", () => {
  test("a cell without a value is null, an empty text is one, and a short row ends in nulls", async () => {
    const columns = [column("n", "integer"), column("s"), column("d", "decimal")];
    const { source } = await read([answer(columns, [row("1", "", "1.50"), row(null, null), row()])]);
    expect(source.columns.map(({ type }) => type)).toEqual(["integer", "varchar", "decimal"]);
    expect(await rowsOf(source)).toEqual([
      [1, "", "1.50"],
      [null, null, null],
      [null, null, null],
    ]);
  });

  test("a row longer than the columns, and an answer of another form, are not Athena's", async () => {
    const { source } = await read([answer([column("a")], [row("1", "2")])]);
    await expect(rowsOf(source)).rejects.toMatchObject({ kind: "connection" });
    for (const body of [
      {},
      { ResultSet: [] },
      { ResultSet: { Rows: {} } },
      { ResultSet: { Rows: [1] } },
      answer([], [{ Data: [{ VarCharValue: 1 }] }]),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a failure names it.
      await expect(read([body])).rejects.toMatchObject({ kind: "connection" });
    }
  });
});

describe("a result small on the wire and large in memory", () => {
  const columns = (count: number) => Array.from({ length: count }, () => column("a"));

  test("of more than 100,000 columns is refused, and one of as many is read", async () => {
    await expect(read([answer(columns(100_001), [])])).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message: "The result has more than 100,000 columns, the most this provider reads. Select fewer columns.",
    });
    expect((await read([answer(columns(100_000), [row()])])).source.columns).toHaveLength(100_000);
  });

  test("of rows that would be filled up to more than 3,000,000 cells is refused, on a later page too", async () => {
    const rows = (count: number) => Array.from({ length: count }, () => row());
    expect(await rowsOf((await read([answer(columns(1_400), rows(999))], { unlimited: true })).source)).toHaveLength(
      999,
    );
    const { source } = await read(
      [answer(columns(3_001), rows(1), { NextToken: "one" }), answer(columns(3_001), rows(1_000))],
      { unlimited: true },
    );
    await expect(rowsOf(source)).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message:
        "A page of this result holds more than 3,000,000 cells, the most it may. Select fewer columns, or fewer rows with a LIMIT.",
    });
  });
});

test("the count of a write is its result's, and a query's zero is none", async () => {
  const count = async (columns: readonly JsonObject[], UpdateCount: unknown) =>
    (await read([answer(columns, [], { UpdateCount })])).source.rowCount;
  expect(await count([column("rows", "bigint")], 3)).toBe(3);
  expect(await count([column("a")], 0)).toBeUndefined();
  expect(await count([], 0)).toBe(0);
  expect(await count([], undefined)).toBeUndefined();
  expect(await count([], 1.5)).toBeUndefined();
});
