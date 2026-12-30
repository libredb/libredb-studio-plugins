/** What an answer may cost before it is parsed: its parts and its nesting, counted outside its strings. */
import { expect, test } from "bun:test";
import { refusesParse } from "../../src/answer";

const nested = (depth: number) => `${"[".repeat(depth)}${"]".repeat(depth)}`;
/** A list of `parts` parts: the list itself, and a comma for each value but the first. */
const list = (parts: number) => `[${"1,".repeat(parts - 1)}1]`;

test("an answer within the bounds is parsed, whatever its strings hold", () => {
  expect(refusesParse('{"sheets":[{"data":[{"rowData":[]}]}]}')).toBeNull();
  expect(refusesParse(`{"a":"${"[{,".repeat(3_000_001)}"}`)).toBeNull();
  expect(refusesParse(`{"a":"\\"${"[".repeat(40)}\\\\"}`)).toBeNull();
  expect(refusesParse(`["${"[".repeat(40)}`)).toBeNull();
});

test("a string ends at its first quote that is not escaped", () => {
  expect(refusesParse(`["\\\\",${nested(32)}]`)).toBe("depth");
  expect(refusesParse(`["\\\\\\"",${nested(32)}]`)).toBe("depth");
});

test("one nested 32 deep is parsed, and one deeper is not", () => {
  expect(refusesParse(nested(32))).toBeNull();
  expect(refusesParse(nested(33))).toBe("depth");
  // What closed again does not count.
  expect(refusesParse(`[${`${nested(31)},`.repeat(5)}1]`)).toBeNull();
});

test("one of 3,000,000 parts is parsed, and one of more is not", () => {
  expect(refusesParse(list(3_000_000))).toBeNull();
  expect(refusesParse(list(3_000_001))).toBe("parts");
});

test("the bounds can be given", () => {
  expect(refusesParse(list(3), { maxParts: 3 })).toBeNull();
  expect(refusesParse(list(4), { maxParts: 3 })).toBe("parts");
  expect(refusesParse(nested(3), { maxDepth: 2 })).toBe("depth");
});
