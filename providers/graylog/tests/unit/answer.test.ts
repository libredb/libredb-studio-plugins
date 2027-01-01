/** The bound before a parse, the digits a parse keeps, and the lists an answer leaves out. */
import { describe, expect, test } from "bun:test";
import { listOf, objectsOf, parseAnswer } from "../../src/answer";

describe("what a parse may cost", () => {
  test("a million parts and 32 levels are parsed, and one more is not", () => {
    expect(parseAnswer(`[${"0,".repeat(999_999)}0]`)).toHaveLength(1_000_000);
    expect(() => parseAnswer(`[${"0,".repeat(1_000_000)}0]`, " Less.")).toThrow(
      "The answer holds more than 1,000,000 values, the most one request may take. Less.",
    );
    expect(parseAnswer(`${"[".repeat(32)}${"]".repeat(32)}`)).toBeArray();
    expect(() => parseAnswer("[".repeat(33))).toThrow("nests deeper than 32 levels");
    // A large answer is asked for again with fewer messages, which would change nothing here.
    const deep = (() => parseAnswer("[".repeat(33))) as () => never;
    expect(deep).toThrow(expect.objectContaining({ kind: "connection" }));
  });

  test("a message counts for nothing, whatever stands in it", () => {
    const a = '"[{,\\'.repeat(300_000);
    expect(parseAnswer(JSON.stringify({ a }))).toEqual({ a });
  });
});

test.each([
  ["9007199254740993", "9007199254740993"],
  ["-9007199254740993", "-9007199254740993"],
  ["9007199254740991", 9007199254740991],
  ["1.0E30", 1e30],
  ["0.1", 0.1],
  ['"9007199254740993"', "9007199254740993"],
])("the value %s keeps its digits", (written, value) => {
  expect(parseAnswer(`{"a":${written}}`)).toEqual({ a: value });
});

test.each(["<html></html>", "", '{"a":1', "nothing"])("%j is no answer of Graylog", (text) => {
  expect(() => parseAnswer(text)).toThrow("not one of Graylog");
});

test("a list that is left out or null is an empty one, and anything else is no answer of Graylog", () => {
  for (const none of [undefined, null, []]) expect([listOf(none), objectsOf(none)]).toEqual([[], []]);
  for (const other of ["x", 1, {}, true]) expect(() => listOf(other)).toThrow("not one of Graylog");
  expect(() => objectsOf([{}, null])).toThrow("not one of Graylog");
  expect(() => objectsOf([[]])).toThrow("not one of Graylog");
});
