/** The requests as the server reads them, and its answers as the package reads them. */
import { describe, expect, test } from "bun:test";
import {
  ByteReader,
  decodeAnswer,
  decodeExecuted,
  decodePage,
  decodePrepared,
  encodeRequest,
  ended,
  FIRST_STATE,
  i32,
  u8,
} from "../../src/codec";
import { MalformedError } from "../../src/errors";
import {
  columnsOf,
  errorOf,
  executed,
  fetched,
  int,
  prepared,
  readRequest,
  rowsOf,
  sized,
  text,
  TYPE,
} from "../helpers/wire";

/** Reads a cell as the hexadecimal digits of its bytes. */
const hex = (cell: ByteReader): string => cell.take(cell.left).toString("hex");

function answered(bytes: Buffer): { readonly result: number; readonly body: ByteReader } {
  const answer = decodeAnswer(bytes);
  if (answer.failed) throw new Error("the answer is a refusal");
  return answer;
}

function preparedOf(bytes: Buffer) {
  const { result, body } = answered(bytes);
  return decodePrepared(result, body);
}

test("a request is its length, the last state, its function and each argument behind its length", () => {
  const state = Buffer.from([1, 2, 3, 4]);
  const bytes = encodeRequest(2, [ended(Buffer.from("SELECT 1")), u8(8), i32(-1)], state);
  expect(readRequest(bytes)?.request).toEqual({
    fn: 2,
    args: [Buffer.from("SELECT 1\0"), Buffer.of(8), int(-1)],
    state,
    text: "SELECT 1",
  });
  expect(readRequest(bytes)?.rest).toHaveLength(0);
  expect(encodeRequest(31, [], FIRST_STATE).toString("hex")).toBe("0000000100ffffff1f");
});

describe("an answer", () => {
  test("below 0 is a refusal with a code and words that end at a NUL", () => {
    expect(decodeAnswer(errorOf({ code: -493, message: "Syntax" }))).toEqual({
      failed: true,
      error: { code: -493, words: Buffer.from("Syntax") },
    });
    const open = Buffer.concat([int(-1), int(-10_012), Buffer.from("no end")]);
    expect(decodeAnswer(open)).toMatchObject({ failed: true, error: { code: -10_012, words: Buffer.from("no end") } });
  });

  test("that is too short for its number is malformed", () => {
    expect(() => decodeAnswer(Buffer.alloc(3))).toThrow(MalformedError);
    expect(() => decodeAnswer(int(-2))).toThrow(MalformedError);
  });
});

describe("a statement the server has read", () => {
  test("has its handle, its kind and its columns", () => {
    const columns = [
      { name: "id", type: TYPE.integer, precision: 10 },
      { name: "n", type: TYPE.numeric, precision: 12, scale: 2 },
      { name: "s", type: TYPE.varchar, collection: 0x20, charset: 3 },
    ];
    expect(preparedOf(prepared(21, columns, 7))).toEqual({
      handle: 7,
      type: 21,
      columns: [
        { type: { code: 8, charset: 5 }, scale: 0, precision: 10, label: Buffer.from("id") },
        { type: { code: 7, charset: 5 }, scale: 2, precision: 12, label: Buffer.from("n") },
        { type: { code: 2, collection: "SET", charset: 3 }, scale: 0, precision: 0, label: Buffer.from("s") },
      ],
    });
  });

  test("that states a type in one byte, as only an older server does, is malformed", () => {
    const [head, count] = [prepared(21).subarray(0, -4), int(1)];
    const rest = columnsOf([{ name: "a", type: 0 }]).subarray(6);
    const older = Buffer.concat([head, count, Buffer.of(0x40 | TYPE.integer, TYPE.integer), rest]);
    expect(() => preparedOf(older)).toThrow(MalformedError);
  });
});

describe("the rows of a page", () => {
  const { columns } = preparedOf(
    prepared(21, [
      { name: "a", type: TYPE.varchar },
      { name: "b", type: TYPE.integer },
    ]),
  );
  const page = (bytes: Buffer, from: number) => decodePage(answered(bytes).body, columns, from, hex);

  test("are their cells, null for NULL, and whether they are the last", () => {
    const rows = [
      ["x", 1],
      [null, 2],
    ];
    expect(page(fetched(rows, 5, true), 5)).toMatchObject({
      rows: [
        ["7800", "00000001"],
        [null, "00000002"],
      ],
      last: true,
    });
    expect(page(fetched([], 5), 5)).toMatchObject({ rows: [], last: false });
  });

  test("that do not follow the rows before them are malformed", () => {
    expect(() => page(fetched([["x", 1]], 5), 6)).toThrow(MalformedError);
    expect(() => page(fetched([["x", 1]], 5), 4)).toThrow(MalformedError);
  });

  test("are refused past a million values, whose bytes are far fewer than an answer may have", () => {
    const row = Buffer.concat([int(1), Buffer.alloc(8), int(-1)]);
    const rows = Buffer.alloc(row.length * 1_000_001, row);
    for (let at = 0; at < 1_000_001; at++) rows.writeInt32BE(at + 1, at * row.length);
    const one = columns.slice(0, 1);
    const read = (count: number) =>
      decodePage(new ByteReader(Buffer.concat([int(count), rows.subarray(0, count * row.length)])), one, 1, hex);
    expect(read(1_000_000).rows).toHaveLength(1_000_000);
    expect(() => read(1_000_001)).toThrow(MalformedError);
  });

  test("that come with a statement and state an error are malformed", () => {
    const answer = Buffer.concat([executed({ type: 21, total: 1 }), int(-1), int(0)]);
    const { result, body } = answered(answer);
    expect(() => decodeExecuted(result, body, columns, hex)).toThrow(MalformedError);
  });

  test("have their type in each cell where the column has none", () => {
    const untyped = preparedOf(prepared(24, [{ name: "", type: TYPE.none }])).columns;
    const cell = Buffer.concat([Buffer.of(0x85, TYPE.integer), int(40)]);
    const seen: unknown[] = [];
    const read = (each: ByteReader, type: unknown): string => {
      seen.push(type);
      return hex(each);
    };
    const { rows } = decodePage(answered(fetched([[cell]], 1)).body, untyped, 1, read);
    expect([rows, seen]).toEqual([[["00000028"]], [{ code: 8, charset: 5 }]]);
  });
});

describe("what EXECUTE answers", () => {
  const { columns } = preparedOf(prepared(21, [{ name: "a", type: TYPE.integer }]));
  const of = (bytes: Buffer, withPage: boolean) => {
    const { result, body } = answered(bytes);
    return decodeExecuted(result, body, withPage ? columns : undefined, hex);
  };

  test("is a number of rows, and the first page where it was asked for", () => {
    expect(of(executed({ type: 20, total: 3 }), false)).toEqual({ total: 3, more: false });
    const first = executed({ type: 21, total: 9, page: rowsOf([[1], [2]]) });
    expect(of(first, true)).toMatchObject({ total: 9, page: { rows: [["00000001"], ["00000002"]], last: false } });
  });

  test("says that the text goes on, with the columns of the statement again", () => {
    expect(of(executed({ type: 47, total: 0, more: true }), false)).toEqual({ total: 0, more: true });
    const first = executed({ type: 21, total: 1, more: true, page: rowsOf([[1]], 1, true) });
    expect(of(first, true)).toMatchObject({ more: true, page: { rows: [["00000001"]], last: true } });
  });
});

test("a text ends before its NUL and may have none", () => {
  const reader = new ByteReader(Buffer.concat([sized(text("a")), sized(Buffer.from("b")), int(0)]));
  expect([reader.text(), reader.text(), reader.text()].map(String)).toEqual(["a", "b", ""]);
});
