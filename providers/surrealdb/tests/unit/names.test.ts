/** Names as a header and as SurrealQL: what is written comes back as the name, and what cannot be is refused. */
import { describe, expect, test } from "bun:test";
import { headerScope, quotedName, shownName, textOfName } from "../../src/names";

test.each([
  ["person", "`person`"],
  ["a b", "`a b`"],
  ["a`b", "`a\\`b`"],
  ["a\\b", "`a\\\\b`"],
  ["a\nb", "`a\nb`"],
  ["x`; DELETE y; `", "`x\\`; DELETE y; \\``"],
])("the name %j stands in backticks", (name, written) => {
  expect(quotedName(name)).toBe(written);
});

test("a name as a text has its quotes and backslashes escaped", () => {
  expect(textOfName("a'b\\")).toBe("'a\\'b\\\\'");
});

test.each([
  ["nothing", ""],
  ["a NUL", "a\0b"],
  ["more than 1,024 characters", "a".repeat(1_025)],
])("%s is no name", (_, name) => {
  expect(() => quotedName(name)).toThrow("is no name of SurrealDB. Nothing was sent.");
  expect(() => textOfName(name)).toThrow("Nothing was sent.");
});

describe("a place in a header", () => {
  test("takes printable ASCII", () => {
    const scope = { namespace: "a b", database: "it's" };
    expect(headerScope(scope)).toBe(scope);
    expect(headerScope({})).toEqual({});
  });

  test.each(["\u00fc", "a\nb", " a", "a ", "", "a".repeat(256)])("refuses %j", (name) => {
    expect(() => headerScope({ namespace: name })).toThrow("The namespace");
    expect(() => headerScope({ namespace: "a", database: name })).toThrow("The database");
  });
});

test("a long name is shown by its beginning", () => {
  expect(shownName("a".repeat(500))).toBe(`${"a".repeat(100)}...`);
});
