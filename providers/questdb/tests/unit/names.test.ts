/** The names that go into a statement: that none can end the text it stands in. */
import { expect, test } from "bun:test";
import { asIdentifier, asText, nameOf } from "../../src/names";

test("a name stands in its quotes as it is", () => {
  for (const name of ["trades", "we ird.name", "tüblo", "a;b", "a`b", "x".repeat(255)]) {
    expect(nameOf([name])).toBe(name);
    expect([asText(name), asIdentifier(name)]).toEqual([`'${name}'`, `"${name}"`]);
  }
});

test.each([
  [["a'b"]],
  [['a"b']],
  [["a\nb"]],
  [["a\u0000"]],
  [["\ud800"]],
  [[""]],
  [[]],
  [["a", "b"]],
  [["x".repeat(256)]],
])("a name no table can have is refused before anything is sent: %j", (path) => {
  expect(() => nameOf(path)).toThrow("is not a name QuestDB can have. Nothing was sent.");
});
