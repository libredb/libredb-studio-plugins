/** A name inside a statement, whatever it holds. */
import { expect, test } from "bun:test";
import { isName, nameValue, quotedName } from "../../src/names";
import { tokensOf } from "../../src/statement";

test.each([
  ["meters", "`meters`", "'meters'"],
  ["d 1003 x", "`d 1003 x`", "'d 1003 x'"],
  ["a`b", "`a``b`", "'a`b'"],
  ["a'b", "`a'b`", "'a\\'b'"],
  ['a"b', '`a"b`', "'a\"b'"],
  ["a\\", "`a\\`", "'a\\\\'"],
  ["a\\'; drop", "`a\\'; drop`", "'a\\\\\\'; drop'"],
  ["日本", "`日本`", "'日本'"],
  ["-- x", "`-- x`", "'-- x'"],
  ["select", "`select`", "'select'"],
  ["a\nb", "`a\nb`", "'a\nb'"],
])("%j is one token as a name and as a value", (name, quoted, value) => {
  expect([quotedName(name), nameValue(name)]).toEqual([quoted, value]);
  expect([...tokensOf(quoted)]).toEqual([{ kind: "name", text: name }]);
  expect([...tokensOf(value)]).toEqual([{ kind: "literal" }]);
});

test.each(["", "a\0b", "x".repeat(193)])("%# is no name, and nothing is asked of it", (name) => {
  expect(isName(name)).toBe(false);
  expect(() => quotedName(name)).toThrow("Nothing was sent.");
  expect(() => nameValue(name)).toThrow("Nothing was sent.");
});

test("what is no text is no name", () => {
  expect([null, undefined, 5, new Uint8Array(1)].map(isName)).toEqual([false, false, false, false]);
  expect(isName("x".repeat(192))).toBe(true);
});
