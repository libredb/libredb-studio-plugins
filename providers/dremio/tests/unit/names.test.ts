/** Names of several parts: read, written so that a statement can hold them, and compared as Dremio does. */
import { describe, expect, test } from "bun:test";
import { namesOf, quoteName, sameNames, shownNames, spelled } from "../../src/names";

const ODD = [
  ["a"],
  ["one", "two"],
  ["select"],
  ["samples.dremio.com"],
  ['a"b'],
  ['"a"b"'],
  [" x "],
  ["2026-01-02"],
  ["ş/%;?#"],
];

describe("a spelling", () => {
  test.each(ODD)("of %j reads back as the same names", (...names) => {
    expect(namesOf(spelled(names))).toEqual(names);
    expect(namesOf(shownNames(names))).toEqual(names);
  });

  test("quotes every name in a path, and only the odd ones for a reader", () => {
    expect(spelled(["one", "select"])).toBe('"one"."select"');
    expect(shownNames(["one", "a.b", "2026"])).toBe('one."a.b"."2026"');
    expect(quoteName('a"b')).toBe('"a""b"');
    expect(quoteName('"a"')).toBe('"""a"""');
  });

  test("of no name, an open quote, a control character or half of a character is none", () => {
    for (const text of ["", ".", "a.", '"a', '"a"b', '""', "a\nb", '"a\u0000"', "\ud800", "x".repeat(1_025)]) {
      expect([text, namesOf(text)]).toEqual([text, undefined]);
    }
    expect(namesOf(Array(16).fill("a").join("."))).toHaveLength(16);
    expect(namesOf(Array(17).fill("a").join("."))).toBeUndefined();
  });
});

test("names are the same without regard to case", () => {
  expect(sameNames(["Lake", "T"], ["lake", "t"])).toBe(true);
  expect(sameNames(["lake"], ["lake", "t"])).toBe(false);
  expect(sameNames(["lake", "a"], ["lake", "b"])).toBe(false);
});
