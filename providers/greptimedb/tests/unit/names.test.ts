/** The names that go into a statement: that none can end the text it stands in. */
import { expect, test } from "bun:test";
import { asIdentifier, asText, isName } from "../../src/names";

test("a name stands in its quotes as it is", () => {
  for (const name of ["cpu", "_a", ":a", "-a", "a.b", "a:b@c#d-e", "x".repeat(255)]) {
    expect([isName(name), asText(name), asIdentifier(name)]).toEqual([true, `'${name}'`, `"${name}"`]);
  }
});

test.each([
  "a'b",
  'a"b',
  "a`b",
  "a\\b",
  "a b",
  "a;b",
  "a\nb",
  "a\n",
  "a\u0000",
  "\ud800",
  "é",
  "1a",
  ".a",
  "",
  "x".repeat(256),
])("a name no table can have is refused before anything is sent: %j", (name) => {
  expect(isName(name)).toBe(false);
  for (const quoted of [asText, asIdentifier]) {
    expect(() => quoted(name)).toThrow("is not a name GreptimeDB can have. Nothing was sent.");
  }
});
