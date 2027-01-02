/** An answer's JSON: its digits, its numbers that are not finite, and what it may cost. */
import { describe, expect, test } from "bun:test";
import { figureOf, isRawNumber, MAX_DEPTH, parseWritten, scan } from "../../src/answer";

const again = (text: string): string => JSON.stringify(parseWritten(text));

test("a number keeps the digits that were sent", () => {
  expect(again("[6.30,-125.50,1.0e-3,12345678901234567890,7]")).toBe("[6.30,-125.50,1.0e-3,12345678901234567890,7]");
  expect(figureOf(parseWritten("6.30"))).toBe(6.3);
  expect(isRawNumber(parseWritten("6.30"))).toBe(true);
  expect(figureOf("6.30")).toBeUndefined();
});

describe("a number that is not finite", () => {
  test.each([
    ['{"Value":[Infinity,-Infinity,NaN]}', { Value: ["Infinity", "-Infinity", "NaN"] }],
    ['{"Value" : [ -Infinity ], "a":-1.5}', { Value: ["-Infinity"], a: -1.5 }],
    ['{"a":"Infinity and \\"NaN\\"","b":NaN}', { a: 'Infinity and "NaN"', b: "NaN" }],
    ['{"a":"\\\\","b":NaN,"c":"\\\\\\""}', { a: "\\", b: "NaN", c: '\\"' }],
    ["NaN", "NaN"],
  ])("%s is read as its word", (text, expected) => {
    expect(parseWritten(text)).toEqual(expected);
  });

  test("beside it every other number keeps its digits", () => {
    expect(again('{"a":NaN,"b":6.30}')).toBe('{"a":"NaN","b":6.30}');
  });

  test.each(["", "<html>", "[1,", '{"a":"x', "Infinity NaN", "[nan]", "[InfinityNaN]", "{'a':1}", '"\\'])(
    "%j is no JSON all the same",
    (text) => {
      expect(parseWritten(text)).toBeUndefined();
    },
  );

  test("is found in a long text within a moment", () => {
    const text = `[${'"x\\"y",-1,'.repeat(300_000)}NaN]`;
    const started = performance.now();
    expect(parseWritten(text)).toHaveLength(600_001);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

test("what an answer may cost is counted before it is parsed", () => {
  expect(scan("[".repeat(MAX_DEPTH) + "]".repeat(MAX_DEPTH)).over).toBeUndefined();
  expect(scan("[".repeat(MAX_DEPTH + 1)).over).toBe("depth");
  expect(scan(`[${"[],".repeat(1_000_001)}[]]`).over).toBe("parts");
});
