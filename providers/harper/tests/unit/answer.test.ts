/** What an answer may cost, what its digits come to, and how a member of one is read. */
import { describe, expect, test } from "bun:test";
import { ExactNumber, figureOf, isObject, jsonOf, memberAt, objectIn } from "../../src/answer";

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

  test("are left alone inside a text, and written again as they came", () => {
    const text = '["9007199254740993",9007199254740993,"\\"","\\\\"]';
    expect(jsonOf(text)).toEqual(["9007199254740993", new ExactNumber("9007199254740993"), '"', "\\"]);
    expect(JSON.stringify(jsonOf(text))).toBe(text);
  });
});

test("a text that is no JSON is none", () => {
  for (const text of ["", "Not found", '[{"id":', '["\\"]', "[9007199254740993"]) {
    expect(jsonOf(text)).toBeUndefined();
  }
});

describe("an answer that would cost too much is not parsed", () => {
  const list = (each: string, count: number) => `[${Array.from({ length: count }, () => each).join()}]`;
  const TOO_MANY = "holds more than 500,000 rows and objects or 2,000,000 values";
  const bytes = (count: number, more = "") => `[{"b":{"type":"Buffer","data":${list("7", count)}${more}}}]`;

  test("for its rows", () => {
    expect(() => jsonOf(list("{}", 500_000))).toThrow(TOO_MANY);
    expect(jsonOf(list("{}", 499_999))).toHaveLength(499_999);
  });

  test("for its values, but not for the numbers of its bytes", () => {
    expect(() => jsonOf(list("1", 2_000_002))).toThrow(TOO_MANY);
    expect(jsonOf(list("1", 2_000_001))).toHaveLength(2_000_001);
    expect(jsonOf(bytes(2_000_002))).toHaveLength(1);
    // What stands behind the bytes, or only looks like them, is counted.
    expect(() => jsonOf(bytes(1, `,"more":${list("1", 2_000_002)}`))).toThrow(TOO_MANY);
    expect(() => jsonOf(`{"type":"Buffer","data":[1,"a",${list("1", 2_000_002)}]}`)).toThrow(TOO_MANY);
    // What only looks like a value inside a text is none.
    expect(jsonOf(`["${",[{".repeat(700_000)}"]`)).toHaveLength(1);
    expect(jsonOf(`["\\"${",[{".repeat(700_000)}"]`)).toHaveLength(1);
  });

  test("for its depth, the list of the bytes being a level", () => {
    const nested = (depth: number) => `${"[".repeat(depth)}${"]".repeat(depth)}`;
    expect(() => jsonOf(nested(65))).toThrow("more than 64 levels deep");
    expect(jsonOf(nested(64))).toBeArray();
    // The depth comes back to where it was behind each value of bytes.
    expect(jsonOf(list('{"type":"Buffer","data":[1,2]}', 100))).toHaveLength(100);
    expect(jsonOf(list('{"type":"Buffer","data":[]}', 100))).toHaveLength(100);
  });
});

test("a member is read only where the object has it itself", () => {
  expect(memberAt({ a: { b: 1 } }, "a", "b")).toBe(1);
  for (const path of [["a", "c"], ["a", "b", "c"], ["constructor"], ["a", "toString"]]) {
    expect(memberAt({ a: { b: 1 } }, ...path)).toBeUndefined();
  }
});

test("a number beside JavaScript's is no object, and no figure", () => {
  const exact = new ExactNumber("9007199254740993");
  expect(isObject(exact)).toBe(false);
  expect([figureOf(exact), figureOf(-1), figureOf(1.5), figureOf("1"), figureOf(3)]).toEqual([
    ...[undefined, undefined, undefined, undefined],
    3,
  ]);
  for (const body of [exact, [], null, "a"]) expect(() => objectIn(body)).toThrow("not one of Harper's");
});
