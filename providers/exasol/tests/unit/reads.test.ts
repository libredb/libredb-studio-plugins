/** The package's own statements: read whole over any number of parts, and bounded. */
import { describe, expect, test } from "bun:test";
import { readAnswer, partOf, type StatementAnswer, statementAnswer } from "../../src/answers";
import { readerOf, readOne } from "../../src/reads";

const COLUMN = { name: "C", dataType: { type: "VARCHAR", size: 2_000_000 } };
const parse = (message: unknown) => readAnswer(Buffer.from(JSON.stringify(message))) as never;

/** A session whose every statement answers `cells`, `part` of them at a time where it is given. */
function sessionOf(cells: readonly unknown[], part = cells.length) {
  let asked = 0;
  const resultSet = {
    numColumns: 1,
    numRows: cells.length,
    columns: [COLUMN],
    ...(part < cells.length ? { numRowsInMessage: 0, resultSetHandle: 1 } : { numRowsInMessage: part, data: [cells] }),
  };
  const results = [{ resultType: "resultSet", resultSet }];
  return {
    formats: { numericCharacters: "", datetimeFormat: "" },
    asked: () => asked,
    execute: async (): Promise<StatementAnswer> =>
      statementAnswer(parse({ status: "ok", responseData: { numResults: 1, results } })),
    rowsFrom: async (_: unknown, start: number) => {
      asked += 1;
      const data = [cells.slice(start, start + part)];
      return partOf(parse({ status: "ok", responseData: { numRows: data[0]!.length, data } }), 1, cells.length - start);
    },
  };
}

test("all rows are read, however they come", async () => {
  const cells = Array.from({ length: 2_500 }, (_, at) => `v${at}`);
  for (const [part, asked] of [
    [2_500, 0],
    [1_000, 3],
  ] as const) {
    const session = sessionOf(cells, part);
    // oxlint-disable-next-line no-await-in-loop -- one session after the other.
    expect((await readerOf(session)("SELECT", 2_500)).flat()).toEqual(cells);
    expect(session.asked()).toBe(asked);
  }
});

test("one cell is read as itself, and none as undefined", async () => {
  expect(await readOne(readerOf(sessionOf(["a"])), "SELECT")).toBe("a");
  expect(await readOne(readerOf(sessionOf([])), "SELECT")).toBeUndefined();
});

describe("an answer that is too much", () => {
  test("in rows is none to this statement", async () => {
    await expect(readerOf(sessionOf(["a", "b"]))("SELECT", 1)).rejects.toThrow("cannot read");
    const changed = { ...sessionOf([]), execute: async () => ({ changed: 1 }) };
    await expect(readerOf(changed)("SELECT", 1)).rejects.toThrow("cannot read");
  });

  test("in bytes is refused, for one statement and for all of a call", async () => {
    const mebibyte = "x".repeat(1_048_576);
    const read = (count: number) => readerOf(sessionOf(Array(count).fill(mebibyte)));
    await expect(read(16)("SELECT", 100)).rejects.toMatchObject({ kind: "byte-budget-refusal" });
    const call = read(15);
    await call("SELECT", 100);
    await call("SELECT", 100);
    await expect(call("SELECT", 100)).rejects.toMatchObject({ kind: "byte-budget-refusal" });
  });
});
