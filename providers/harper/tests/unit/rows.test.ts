/** What a list of records comes to as a table. */
import { describe, expect, test } from "bun:test";
import { BATCH_MAX_BYTES, encodedRowBytes, ROW_MAX_PARTS, staysTextWarning } from "@libredb/provider-sdk/calls";
import { rowsIn, shownRows } from "../../src/rows";

const LIMIT = { maxRows: 100_000, maxBytes: 64 * BATCH_MAX_BYTES, measure: encodedRowBytes };

const shown = async (text: string) => {
  const { columns, source, notices } = shownRows(rowsIn(text));
  const rows: (readonly unknown[])[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one batch after the other, as the host asks.
    const batch = await source.next(LIMIT);
    rows.push(...batch.rows);
    done = batch.done;
  }
  return { columns: columns.map(({ name }) => name), rows, notices };
};
const cell = async (value: string) => (await shown(`[{"a":${value}}]`)).rows[0]?.[0];

test("the columns are the members of all rows, in the order they first appear", async () => {
  expect(await shown('[{"b":1},{"a":2,"b":3},{"c":null}]')).toEqual({
    columns: ["b", "a", "c"],
    rows: [
      [1, null, null],
      [3, 2, null],
      [null, null, null],
    ],
    notices: [],
  });
  expect(await shown(" [ ] ")).toEqual({ columns: [], rows: [], notices: [] });
});

test("a member named like one every object has is a column of its own", async () => {
  expect(await shown('[{"__proto__":1,"constructor":2},{"x":3}]')).toMatchObject({
    columns: ["__proto__", "constructor", "x"],
    rows: [
      [1, 2, null],
      [null, null, 3],
    ],
  });
});

test("rows without a member are told", async () => {
  expect(await shown("[{},{}]")).toEqual({
    columns: [],
    rows: [[], []],
    notices: ["No row holds an attribute of these names. Harper compares names by case."],
  });
});

describe("a value", () => {
  test.each([
    ["1.5", 1.5],
    ["9007199254740993", BigInt("9007199254740993")],
    ["-9223372036854775808", BigInt("-9223372036854775808")],
    ["9223372036854775808", "9223372036854775808"],
    ["123456789012345678901234567890", "123456789012345678901234567890"],
    ["0.12345678901234567890", "0.12345678901234567890"],
    ['"2026-12-29T10:11:12.345Z"', "2026-12-29T10:11:12.345Z"],
    ["true", true],
    ["null", null],
    ['{"type":"Buffer","data":[0,255]}', Uint8Array.of(0, 255)],
    ['{"type":"Buffer","data":[]}', Uint8Array.of()],
    ['{"type":"Buffer","data":[256]}', { type: "Buffer", data: [256] }],
    ['{"type":"Buffer","data":[1.5]}', { type: "Buffer", data: [1.5] }],
    ['{"type":"Buffer","data":[1],"x":1}', { type: "Buffer", data: [1], x: 1 }],
    ['{"type":"Buffer","data":"a"}', { type: "Buffer", data: "a" }],
    ['[1,{"n":9007199254740993}]', [1, { n: BigInt("9007199254740993") }]],
  ] as const)("%s", async (sent, value) => {
    expect(await cell(sent)).toEqual(value as never);
  });

  test("of an object keeps a member of any name", async () => {
    expect(Object.keys((await cell('{"__proto__":1,"a":2}')) as object)).toEqual(["__proto__", "a"]);
  });
});

test("an answer that is no list of records is told", () => {
  for (const text of ["[[1,2]]", "[1]", "[null]", "{}", '"[{}]"', "[9007199254740993]"]) {
    expect(() => shownRows(rowsIn(text))).toThrow("Harper answered this SELECT in a form that is no table of rows.");
  }
  for (const text of ["", "[{}", '[{"a":1},]', "[{}]]", "[{}] x", '[{"a":}]', "[{]}", "<html>"]) {
    expect(() => shownRows(rowsIn(text))).toThrow("not one of Harper's operations API");
  }
  expect(() => rowsIn(`[${"{},".repeat(500_001)}{}]`)).toThrow("holds more than 500,000 rows");
  expect(() => shownRows(rowsIn(`[{"a":${"[".repeat(65)}${"]".repeat(65)}}]`))).toThrow("more than 64 levels deep");
});

test("a table is not made where its empty cells alone would fill the memory", () => {
  const rows = Array.from({ length: 2_300 }, (_, at) => `{"c${at}":${at}}`);
  expect(() => shownRows(rows)).toThrow(
    "The result is a table of 2,300 rows and 2,300 columns, more than 5,000,000 cells. Ask for fewer rows, or name the columns.",
  );
  expect(shownRows(rows.slice(0, 2_200)).columns).toHaveLength(2_200);
});

describe("the values of a row", () => {
  test("are made as the row is asked for, and no two rows of a megabyte at once", async () => {
    const large = `{"a":"${"x".repeat(BATCH_MAX_BYTES)}"}`;
    const { source } = shownRows(rowsIn(`[{"a":[1]},${large},${large},{"a":2}]`));
    const asked = { ...LIMIT, readsNextRowBytes: true as const };
    const size = Buffer.byteLength(large);
    expect(await source.next(asked)).toEqual({ rows: [[[1]]], done: false, nextRowBytes: size });
    const first = await source.next(asked);
    expect({ ...first, rows: first.rows.length }).toEqual({ rows: 1, done: false, nextRowBytes: size });
    expect((await source.next(asked)).rows).toHaveLength(1);
    expect(await source.next(asked)).toEqual({ rows: [[2]], done: true });
    expect(await source.close()).toBeUndefined();
    expect({ whole: source.runsWhole, count: source.rowCount }).toEqual({ whole: true, count: 4 });
  });

  test("stay the server's text where its lists and objects have too many items", async () => {
    const long = `[${"[77],".repeat(ROW_MAX_PARTS)}7]`;
    const bytes = `{"type":"Buffer","data":[${"255,".repeat(ROW_MAX_PARTS)}255]}`;
    const text = `[{"id":1,"l":[1]},{"id": 9007199254740993 , "l" : ${long}, "o":{"9":1}, "t":"[,", "\u0062":${bytes}}]`;
    const { columns, rows, notices } = await shown(text);
    expect(columns).toEqual(["id", "l", "o", "t", "b"]);
    expect(rows[0]).toEqual([1, [1], null, null, null]);
    expect(rows[1]?.slice(0, 4)).toEqual([BigInt("9007199254740993"), long, '{"9":1}', "[,"]);
    expect(rows[1]?.[4]).toHaveLength(ROW_MAX_PARTS + 1);
    expect(notices).toEqual([staysTextWarning(["l", "o"]).message]);
    expect(shownRows(rowsIn(text)).columns.map(({ type }) => type)).toEqual([
      "BigInt",
      "Any",
      "Any",
      undefined,
      "Bytes",
    ]);
    expect(() => shownRows(rowsIn(`[{"l":${long},"x":nope}]`))).toThrow("not one of Harper's");
  });
});
