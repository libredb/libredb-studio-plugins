/** The page of a result: which rows are asked for, when, and what is known of their number. */
import { describe, expect, test } from "bun:test";
import { encodedRowBytes, type PageBound } from "@libredb/provider-sdk/calls";
import { type HeadColumn, partOf, readAnswer, type ResultHead, statementAnswer } from "../../src/answers";
import { columnsOf, noticesOf, rowsOf } from "../../src/rows";

const FORMATS = { numericCharacters: ".,", datetimeFormat: "" };
const N: HeadColumn = { name: "N", type: "DECIMAL", precision: 18, scale: 0 };

const numbers = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, at) => from + at);

/** A result of `rows` rows of which `inline` came with the answer, whose others come `part` at a time. */
function result(rows: number, inline: number, page: PageBound, part = 400) {
  const head = (
    statementAnswer(
      readAnswer(
        Buffer.from(
          JSON.stringify({
            status: "ok",
            responseData: {
              numResults: 1,
              results: [
                {
                  resultType: "resultSet",
                  resultSet: {
                    numColumns: 1,
                    numRows: rows,
                    numRowsInMessage: inline,
                    ...(inline < rows ? { resultSetHandle: 1 } : {}),
                    columns: [{ name: "N", dataType: { type: "DECIMAL", precision: 18, scale: 0 } }],
                    data: [numbers(0, inline)],
                  },
                },
              ],
            },
          }),
        ),
      ) as never,
    ) as { head: ResultHead }
  ).head;
  const asked: number[] = [];
  let closed = 0;
  const source = rowsOf({
    session: {
      formats: FORMATS,
      async rowsFrom({ rows: all }, start) {
        asked.push(start);
        const data = [numbers(start, Math.min(start + part, all))];
        const responseData = { numRows: data[0]!.length, data };
        return partOf(readAnswer(Buffer.from(JSON.stringify({ status: "ok", responseData }))) as never, 1, all - start);
      },
    },
    head,
    page,
    stopped: () => undefined,
    closed: () => (closed += 1),
  });
  const all = async () => {
    const read: unknown[] = [];
    const sizes: number[] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull at a time, as the host asks.
      const batch = await source.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: encodedRowBytes });
      read.push(...batch.rows.flat());
      sizes.push(batch.rows.length);
      ({ done } = batch);
    }
    return { read, sizes };
  };
  return { source, asked, all, closed: () => closed };
}

describe("a page", () => {
  test.each([
    [0, 1],
    [0, 999],
    [0, 1_000],
    [0, 1_001],
    [250, 100],
    [999, 2],
    [1_000, 500],
    [2_400, 500],
    [2_500, 10],
    [9_000, 10],
  ])("behind %i rows of %i rows is the same however the rows come", async (offset, limit) => {
    const wanted = numbers(0, 2_500).slice(offset, offset + limit);
    // The server ends the result behind the page.
    const rows = Math.min(2_500, offset + limit);
    for (const inline of [0, 300, 1_000, rows]) {
      // oxlint-disable-next-line no-await-in-loop -- one result after the other.
      const { read } = await result(rows, Math.min(inline, rows), { offset, limit }).all();
      expect(read).toEqual(wanted);
    }
  });

  test("asks for no row in front of it, and for none before the host does", async () => {
    const { asked, all } = result(3_000, 100, { offset: 2_000, limit: 1_000 }, 600);
    await Bun.sleep(0);
    expect(asked).toEqual([]);
    await all();
    expect(asked).toEqual([2_000, 2_600]);
    const inside = result(1_200, 1_100, { offset: 1_000, limit: 200 });
    await inside.all();
    expect(inside.asked).toEqual([1_100]);
  });

  test("comes in batches of at most a thousand rows", async () => {
    const { sizes } = await result(2_500, 2_500, { unlimited: true }).all();
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1_000);
  });
});

test("a batch ends in front of the row that would pass a mebibyte", async () => {
  const cells = Array(7).fill("w".repeat(300_000));
  const columns = [{ name: "V", dataType: { type: "VARCHAR", size: 300_000 } }];
  const resultSet = { numColumns: 1, numRows: 7, numRowsInMessage: 7, columns, data: [cells] };
  const responseData = { numResults: 1, results: [{ resultType: "resultSet", resultSet }] };
  const told = statementAnswer(readAnswer(Buffer.from(JSON.stringify({ status: "ok", responseData }))) as never);
  const { head } = told as { head: ResultHead };
  const session = { formats: FORMATS, rowsFrom: () => Promise.reject(new Error("no more was to be asked for")) };
  const source = rowsOf({ session, head, page: { unlimited: true }, stopped: () => undefined, closed() {} });
  const left: number[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull at a time, as the host asks.
    ({ done } = await source.next({ maxRows: 1_000, maxBytes: 4_194_304, measure: encodedRowBytes }));
    left.push(head.cells.left);
  }
  expect(left).toEqual([4, 1, 0]);
});

test("the number of rows is told only where the server knows it", () => {
  const known = (rows: number, page: PageBound) => result(rows, Math.min(rows, 10), page).source.rowCount;
  expect(known(5, { offset: 0, limit: 10 })).toBe(5);
  expect(known(10, { offset: 0, limit: 10 })).toBeUndefined();
  expect(known(15, { offset: 10, limit: 10 })).toBe(15);
  expect(known(20, { offset: 10, limit: 10 })).toBeUndefined();
  expect(known(0, { offset: 0, limit: 10 })).toBe(0);
  expect(known(5_000, { unlimited: true })).toBe(5_000);
});

test("the end of a source is told", async () => {
  const { source, closed } = result(5_000, 0, { offset: 0, limit: 100 });
  expect(closed()).toBe(0);
  await source.close();
  expect(closed()).toBe(1);
});

test("a part without a row, or with more than are left, is no answer", () => {
  const part = (numRows: number, data: unknown) => () =>
    partOf(readAnswer(Buffer.from(JSON.stringify({ status: "ok", responseData: { numRows, data } }))) as never, 1, 5);
  expect(part(5, [[1, 2, 3, 4, 5]])().left).toBe(5);
  expect(part(0, [[]])).toThrow("cannot read");
  expect(part(6, [[1, 2, 3, 4, 5, 6]])).toThrow("cannot read");
  expect(part(2, [[1]])).toThrow("cannot read");
});

describe("the columns", () => {
  const named = (...names: string[]) => columnsOf(names.map((name) => ({ ...N, name }))).map(({ name }) => name);

  test("have names of their own", () => {
    expect(named("A", "B", "A", "A")).toEqual(["A", "B", "A (2)", "A (3)"]);
    expect(named("A", "A", "A (2)")).toEqual(["A", "A (3)", "A (2)"]);
    expect(named("A", "A (2)", "A")).toEqual(["A", "A (2)", "A (3)"]);
  });

  test("of ten thousand equal names are named at once", () => {
    const names = named(...(Array(10_000).fill("A") as string[]));
    expect(new Set(names).size).toBe(10_000);
  });
});

test("the notices name the columns as they are shown, a hundred at the most", () => {
  const session = { formats: { numericCharacters: ".,", datetimeFormat: "YYYY-MM-DD" } };
  const time: HeadColumn = { name: "T", type: "TIMESTAMP", precision: 3 };
  const { head: _, ...rest } = { head: undefined, rows: 0, handle: undefined, cells: undefined as never };
  expect(noticesOf({ session: session as never, head: { ...rest, columns: [time, time, N] } })).toEqual([
    { message: expect.stringContaining("T keeps 3 digits") },
    { message: expect.stringContaining("T (2) keeps 3 digits") },
  ]);
  expect(noticesOf({ session: session as never, head: { ...rest, columns: Array(500).fill(time) } })).toHaveLength(100);
});
