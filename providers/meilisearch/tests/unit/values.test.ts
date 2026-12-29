/** A member of a document as a cell. */
import { describe, expect, test } from "bun:test";
import { parseExact } from "../../src/answer";
import { documentsIn } from "../../src/rows";
import { cellOf } from "../../src/values";

const cell = (json: string) => cellOf(parseExact(json));

test.each([
  '"text"',
  "42",
  "0.1",
  "true",
  "null",
  '"NaN"',
  '"2026-12-28T10:11:12.345Z"',
  '["b","a","b"]',
  "[]",
  '{"a":{"b":1}}',
])("%s stays as it is", (json) => {
  expect(cell(json)).toEqual({ value: JSON.parse(json) });
});

test.each(["9007199254740993", "-9223372036854775808", "1234567890.12345678901"])(
  "%s is a text of its digits",
  (digits) => {
    expect(cell(digits)).toEqual({ value: digits });
  },
);

describe("a document or a list that holds such a number", () => {
  test("shows the digits, and carries its own text", () => {
    const text = '{"id":"c1","big":9007199254740993,"deep":[{"n":-9223372036854775808}],"small":1.5}';
    expect(cell(text)).toEqual({
      value: { id: "c1", big: "9007199254740993", deep: [{ n: "-9223372036854775808" }], small: 1.5 },
      text,
    });
    expect(cell("[1,9007199254740993]")).toEqual({ value: [1, "9007199254740993"], text: "[1,9007199254740993]" });
  });

  test("keeps a member named like the prototype", () => {
    const { value } = cell('{"__proto__":{"n":9007199254740993},"constructor":1}');
    expect(Object.keys(value as object)).toEqual(["__proto__", "constructor"]);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
  });
});

test("an answer of more documents than were asked for is none of Meilisearch", () => {
  const body = { results: [{ id: 1 }, { id: 2 }] };
  expect(documentsIn(body, "results", 2)).toHaveLength(2);
  expect(() => documentsIn(body, "results", 1)).toThrow("not one of Meilisearch");
});
