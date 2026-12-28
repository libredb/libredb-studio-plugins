/** The bound before a parse, and the parse that keeps every digit. */
import { describe, expect, test } from "bun:test";
import { figureOf, isRawNumber, parseExact, parseLiteral, refusesParse } from "../../src/answer";

describe("what a parse may cost", () => {
  test("a million parts and 64 levels are parsed, and one more is not", () => {
    expect(refusesParse(`[${"0,".repeat(999_999)}0]`)).toBeNull();
    expect(refusesParse(`[${"0,".repeat(1_000_000)}0]`)).toBe("parts");
    expect(refusesParse(`${"[".repeat(64)}${"]".repeat(64)}`)).toBeNull();
    expect(refusesParse("[".repeat(65))).toBe("depth");
  });

  test("a text counts for nothing, whatever stands in it", () => {
    expect(refusesParse(JSON.stringify({ a: '"[{,\\'.repeat(100_000) }))).toBeNull();
    expect(refusesParse('"a\\\\"')).toBeNull();
    expect(refusesParse('"never closed')).toBeNull();
  });
});

describe("a number", () => {
  test.each([
    "9007199254740993",
    "-9223372036854775808",
    "9223372036854775807",
    "1234567890.12345678901",
    "9007199254740992",
  ])("%s keeps its digits", (digits) => {
    const parsed = parseExact(`{"a":${digits}}`) as { readonly a: unknown };
    expect(isRawNumber(parsed.a)).toBeTrue();
    expect(JSON.stringify(parsed)).toBe(`{"a":${digits}}`);
  });

  test.each(["42", "0.1", "-0.5", "1.5e3", "9007199254740991"])("%s is a number", (digits) => {
    expect(parseExact(digits)).toBe(Number(digits));
  });

  test("is written as it was typed where the whole request is", () => {
    const text = '{"a":[1.10,1e2,9007199254740993],"__proto__":{"constructor":-0}}';
    expect(JSON.stringify(parseLiteral(text))).toBe(text);
  });

  test("a figure is read from either form, and from nothing else", () => {
    expect(figureOf(3)).toBe(3);
    expect(figureOf(parseExact("9007199254740993"))).toBe(9_007_199_254_740_992);
    for (const other of ["3", null, undefined, {}, []]) expect(figureOf(other)).toBeUndefined();
  });
});
