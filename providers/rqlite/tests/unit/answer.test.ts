/** What an answer may cost, what its digits come to, and which forms are rqlite's. */
import { describe, expect, test } from "bun:test";
import { ExactNumber, jsonOf, memberAt, outcomesOf, rowsOf } from "../../src/answer";
import { RqliteError } from "../../src/errors";

const refused = (words: string) => new RqliteError("query", words);
const outcomes = (body: unknown, count = 1) => outcomesOf(body, count, refused);

describe("the digits of a number", () => {
  test("are kept where a JavaScript number holds them, and beside it where none does", () => {
    const text =
      "[1, -0.5, 1e20, 0.1, 9007199254740992, 9007199254740993, -9223372036854775808, 0.12345678901234567890]";
    expect(jsonOf(text)).toEqual([
      ...[1, -0.5, 1e20, 0.1, 9_007_199_254_740_992],
      ...[new ExactNumber("9007199254740993"), new ExactNumber("-9223372036854775808")],
      new ExactNumber("0.12345678901234567890"),
    ]);
  });

  test("are left alone inside a text", () => {
    expect(jsonOf('["9007199254740993", 9007199254740993, "\\"", "\\\\"]')).toEqual([
      ...["9007199254740993", new ExactNumber("9007199254740993"), '"', "\\"],
    ]);
  });
});

test("a text that is no JSON is none", () => {
  for (const text of ["", "leader not found", '{"results":[', '["\\"]', "[9007199254740993"]) {
    expect(jsonOf(text)).toBeUndefined();
  }
});

describe("an answer that would cost too much is not parsed", () => {
  const list = (each: string, count: number) => `[${Array.from({ length: count }, () => each).join()}]`;

  test("for its rows", () => {
    expect(() => jsonOf(list("[]", 500_000))).toThrow(
      "holds more than 500,000 rows or 2,000,000 values, each byte of a blob one of them",
    );
    expect(jsonOf(list("{}", 1_000))).toHaveLength(1_000);
  });

  test("for its values, each byte of a blob one of them", () => {
    expect(() => jsonOf(list("1", 2_000_002))).toThrow("the most one request may take. Ask for fewer rows or columns.");
    const blob = (bytes: number) => `{"results":[{"values":[[${list("1", bytes)}]]}]}`;
    expect(() => jsonOf(blob(2_000_002))).toThrow("each byte of a blob one of them");
    expect(memberAt(jsonOf(blob(1_999_999)), "results")).toHaveLength(1);
    // What only looks like a value inside a text is none.
    expect(jsonOf(`["${",[{".repeat(700_000)}"]`)).toHaveLength(1);
    expect(jsonOf(`["\\"${",[{".repeat(700_000)}"]`)).toHaveLength(1);
  });

  test("for its depth", () => {
    expect(() => jsonOf("[".repeat(40))).toThrow("not one of rqlite");
    expect(jsonOf(`${"[".repeat(32)}${"]".repeat(32)}`)).toBeArray();
  });
});

describe("the outcome of a statement", () => {
  test("is rows, a change or a refusal", () => {
    const table = { columns: ["a"], types: ["integer"], values: [[1]] };
    const body = { results: [table, { rows_affected: 2, last_insert_id: 9 }, {}, { error: "no such table: t" }] };
    expect(outcomes(body, 4)).toEqual([
      table,
      { changed: 2 },
      { changed: 0 },
      { refusal: refused("no such table: t") },
    ]);
    expect(outcomes({ results: [{ columns: ["a"], types: ["text"] }] })).toEqual([
      { columns: ["a"], types: ["text"], values: [] },
    ]);
  });

  test.each([
    [undefined],
    [{}],
    [{ results: {} }],
    [{ results: [] }],
    [{ results: [{}, {}] }],
    [{ results: [null] }],
    [{ results: [{ rows_affected: "1" }] }],
    [{ results: [{ rows_affected: 1.5 }] }],
    [{ results: [{ last: 1 }] }],
    [{ results: [{ columns: ["a"] }] }],
    [{ results: [{ columns: ["a"], types: [] }] }],
    [{ results: [{ columns: [1], types: [""] }] }],
    [{ results: [{ columns: ["a"], types: [1] }] }],
    [{ results: [{ columns: ["a"], types: [""], values: {} }] }],
    [{ results: [{ columns: ["a"], types: [""], values: [[1, 2]] }] }],
    [{ results: [{ columns: ["a"], types: [""], values: [{ a: 1 }] }] }],
  ])("is none of rqlite's: %j", (body) => {
    expect(() => outcomes(body)).toThrow("The answer is not one of rqlite. Check Host and Port.");
  });

  test("gives the package's own reads its rows, or its refusal", () => {
    expect(rowsOf({ columns: ["a", "b"], types: ["", ""], values: [[1, "x"]] }, ["a", "b"])).toEqual([
      { a: 1, b: "x" },
    ]);
    expect(() => rowsOf({ refusal: refused("no such table: t") }, ["a"])).toThrow("no such table: t");
    expect(() => rowsOf({ changed: 1 }, [])).toThrow("not one of rqlite");
    expect(() => rowsOf(undefined, [])).toThrow("not one of rqlite");
  });
});

test("a member is read only where the object has it itself", () => {
  expect(memberAt({ a: { b: 1 } }, "a", "b")).toBe(1);
  for (const path of [["a", "c"], ["a", "b", "c"], ["constructor"], ["a", "toString"]]) {
    expect(memberAt({ a: { b: 1 } }, ...path)).toBeUndefined();
  }
});
