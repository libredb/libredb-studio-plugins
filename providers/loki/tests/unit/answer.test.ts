/** The bound before a parse, and the lists an answer leaves out. */
import { describe, expect, test } from "bun:test";
import { listOf, objectsOf, refusesParse, textsOf } from "../../src/answer";

describe("what a parse may cost", () => {
  test("a million parts and 32 levels are parsed, and one more is not", () => {
    expect(refusesParse(`[${"0,".repeat(999_999)}0]`)).toBeNull();
    expect(refusesParse(`[${"0,".repeat(1_000_000)}0]`)).toBe("parts");
    expect(refusesParse(`${"[".repeat(32)}${"]".repeat(32)}`)).toBeNull();
    expect(refusesParse("[".repeat(33))).toBe("depth");
  });

  test("a line of a log counts for nothing, whatever stands in it", () => {
    expect(refusesParse(JSON.stringify({ a: '"[{,\\'.repeat(100_000) }))).toBeNull();
    expect(refusesParse('"never closed')).toBeNull();
  });
});

test("a list that is left out or null is an empty one, and anything else is no answer of Loki", () => {
  for (const none of [undefined, null, []])
    expect([listOf(none), objectsOf(none), textsOf(none)]).toEqual([[], [], []]);
  for (const other of ["x", 1, {}, true]) expect(() => listOf(other)).toThrow("not one of Loki");
  expect(() => objectsOf([{}, null])).toThrow("not one of Loki");
  expect(() => objectsOf([[]])).toThrow("not one of Loki");
  expect(() => textsOf(["a", 1])).toThrow("not one of Loki");
});
