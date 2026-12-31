/** A message read where it stands: its members, its lists of cells, and what is no message of the protocol. */
import { describe, expect, test } from "bun:test";
import { readAnswer, statementAnswer } from "../../src/answers";
import { type CellReader, MAX_COLUMNS } from "../../src/cells";

const UNREADABLE = "Exasol sent a message this package cannot read.";
const asItIs: CellReader = (text, isNumber) => (isNumber ? Number(text) : text);
const digits: CellReader = (text) => text;

const column = (name: string) => ({ name, dataType: { type: "VARCHAR", size: 10 } });
/** The answer to a statement with the lists `data` written as they are. */
function message(data: string, columns: number, rows: number): string {
  const head = JSON.stringify(Array.from({ length: columns }, (_, at) => column(`C${at}`)));
  return `{"status":"ok","responseData":{"results":[{"resultType":"resultSet","resultSet":{"numColumns":${columns},"numRows":${rows},"numRowsInMessage":${rows},"columns":${head},"data":${data}}}],"numResults":1}}`;
}

function rowsOf(text: string, reader: CellReader = asItIs): unknown[][] {
  const answer = readAnswer(Buffer.from(text));
  if ("failure" in answer) throw new Error("the message is a failure");
  const read = statementAnswer(answer);
  if (!("head" in read)) throw new Error("the message has no rows");
  const { cells, columns } = read.head;
  const rows: unknown[][] = [];
  while (cells.left > 0) rows.push(cells.take(columns.map(() => reader)));
  return rows;
}

describe("the cells", () => {
  test("come row by row from lists by column", () => {
    expect(rowsOf(message('[[1,2],["a","b"],[true,null]]', 3, 2))).toEqual([
      [1, "a", true],
      [2, "b", null],
    ]);
    expect(rowsOf(message(' [ [ 1 , 2 ] ,\n[ "a" , "b" ] ] ', 2, 2))).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
  });

  test("keep every character of a text", () => {
    const texts = ["", '"', "\\", "],[", "\u0001", "\n", "é", "\u{1F600}", "\ud800", "\\u0041", 'a\\"b'];
    expect(rowsOf(message(JSON.stringify([texts]), 1, texts.length))).toEqual(texts.map((text) => [text]));
    expect(rowsOf(message('[["\\u0041\\ud83d\\ude00\\/"]]', 1, 1))).toEqual([["A\u{1F600}/"]]);
  });

  test("keep every digit of a number", () => {
    const numbers = "0,-0,999999999999999999,-999999999999999999,9007199254740993,1.50,1e22,1E-3";
    expect(rowsOf(message(`[[${numbers}]]`, 1, 8), digits).flat()).toEqual(numbers.split(","));
  });

  test("are passed over without being made", () => {
    const text = message(`[[1,2,3],["a","]","\\""]]`, 2, 3);
    const answer = readAnswer(Buffer.from(text));
    const read = statementAnswer(answer as never) as { head: { cells: import("../../src/cells").Cells } };
    const { cells } = read.head;
    cells.pass(2);
    expect([cells.left, cells.size()]).toEqual([1, 1 + 4]);
    expect(cells.take([asItIs, asItIs])).toEqual([3, '"']);
    expect(cells.left).toBe(0);
  });

  test("may be none", () => {
    for (const data of ["[]", "[[],[]]"]) expect(rowsOf(message(data, 2, 0))).toEqual([]);
  });
});

test("a message that is cut at any byte is no message", () => {
  const whole = Buffer.from(message('[[1,2],["a","é\\n"]]', 2, 2));
  for (let length = 0; length < whole.length; length += 1) {
    expect(() => readAnswer(whole.subarray(0, length))).toThrow(UNREADABLE);
  }
  expect(() => readAnswer(whole)).not.toThrow();
});

describe("what is no message of the protocol", () => {
  test.each([
    ["a list with one cell too few", message('[[1,2],["a"]]', 2, 2)],
    ["one list too few", message("[[1,2]]", 2, 2)],
    ["one list too many", message("[[1,2],[1,2],[1,2]]", 2, 2)],
    ["more rows than it states", message("[[1,2,3]]", 1, 2)],
    ["rows it states and does not hold", message("[]", 1, 2)],
    ["a list in a cell", message("[[[1]]]", 1, 1)],
    ["an object in a cell", message("[[{}]]", 1, 1)],
    ["something behind it", `${message("[[1]]", 1, 1)}{}`],
    ["a member twice", message("[[1]]", 1, 1).replace('"status":"ok"', '"status":"ok","status":"ok"')],
    ["another status", '{"status":"maybe"}'],
    ["no object", "[]"],
    ["an error without its words", '{"status":"error"}'],
    ["an error with a code that is none", '{"status":"error","exception":{"text":"a","sqlCode":"4200\\n"}}'],
  ])("%s", (_, text) => {
    expect(() => rowsOf(text)).toThrow(UNREADABLE);
  });

  test.each(["[[,1]]", "[[1 2]]", "[[1,]]", "[[tru]]", "[[nul]]", "[[01]]", "[[+1]]", "[[1.]]", "[[.5]]", "[[-]]"])(
    "the cells %s",
    (data) => {
      const rows = data.includes(",") ? 2 : 1;
      expect(() => rowsOf(message(data, 1, rows))).toThrow(UNREADABLE);
    },
  );

  test("a first list with one cell too few, before a row of it is read", () => {
    expect(() => readAnswer(Buffer.from(message('[[1],["a","b"]]', 2, 2)))).toThrow(UNREADABLE);
  });

  test("a text with an escape that is none", () => {
    expect(() => rowsOf(message('[["\\x"]]', 1, 1))).toThrow(UNREADABLE);
    expect(() => rowsOf(message('[["a\nb\\n"]]', 1, 1))).toThrow(UNREADABLE);
  });
});

test("members the package does not know are passed over, in any order, sixteen deep", () => {
  const nested = (depth: number): string => `${"[".repeat(depth)}{"a":[1,"]"]}${"]".repeat(depth)}`;
  const answered = (value: string): string =>
    `{"later":${value},"responseData":{"numResults":1,"other":{"b":null},"results":[{"rowCount":3,"resultType":"rowCount"}]},"status":"ok"}`;
  const changed = (text: string) => statementAnswer(readAnswer(Buffer.from(text)) as never);
  expect(changed(answered(nested(14)))).toEqual({ changed: 3 });
  expect(() => changed(answered(nested(15)))).toThrow(UNREADABLE);
});

test("a result has at most ten thousand columns", () => {
  const lists = (count: number) => `[${Array(count).fill("[1]").join()}]`;
  expect(rowsOf(message(lists(MAX_COLUMNS), MAX_COLUMNS, 1))[0]).toHaveLength(MAX_COLUMNS);
  expect(() => rowsOf(message(lists(MAX_COLUMNS + 1), MAX_COLUMNS + 1, 1))).toThrow(UNREADABLE);
});

describe("the head of a result", () => {
  const head = (resultSet: object, more: object = {}) => {
    const results = [{ resultType: "resultSet", resultSet: { numColumns: 1, columns: [column("A")], ...resultSet } }];
    return () =>
      statementAnswer(
        readAnswer(
          Buffer.from(JSON.stringify({ status: "ok", responseData: { results, numResults: 1, ...more } })),
        ) as never,
      );
  };

  test("with rows that did not come needs what they are asked for by", () => {
    expect(head({ numRows: 1_000, numRowsInMessage: 0, resultSetHandle: 7 })()).toMatchObject({
      head: { rows: 1_000, handle: 7 },
    });
    expect(head({ numRows: 1_000, numRowsInMessage: 0 })).toThrow(UNREADABLE);
    expect(head({ numRows: 1, numRowsInMessage: 2, data: [[1, 2]] })).toThrow(UNREADABLE);
  });

  test("states whole numbers and as many columns as it has", () => {
    expect(head({ numRows: -1, numRowsInMessage: 0 })).toThrow(UNREADABLE);
    expect(head({ numRows: 0.5, numRowsInMessage: 0 })).toThrow(UNREADABLE);
    expect(head({ numRows: 0, numRowsInMessage: 0, numColumns: 2 })).toThrow(UNREADABLE);
    expect(head({ numRows: 0, numRowsInMessage: 0, numColumns: 0, columns: [] })).toThrow(UNREADABLE);
  });

  test("is one of one", () => {
    expect(head({ numRows: 0, numRowsInMessage: 0 }, { numResults: 2 })).toThrow(UNREADABLE);
  });
});
