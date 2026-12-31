/** Names as they go into a statement: any text is one, and none ends the quotes it stands in. */
import { expect, test } from "bun:test";
import { asIdentifier, asText, databaseOf, isName, objectOf } from "../../src/names";
import { tokensOf } from "../../src/statement";

const NAMES = [
  "plain",
  "with space",
  "it's",
  'dou"ble',
  "back`tick",
  "back\\slash",
  "\\'",
  '\\"',
  "ü$$",
  "a\nb",
  "--",
  "x);DROP",
];

test.each(NAMES)("%j is one text and one name", (name) => {
  expect([...tokensOf(asText(name))]).toMatchObject([{ kind: "text", value: name }]);
  expect([...tokensOf(asIdentifier(name))]).toMatchObject([{ kind: "name", value: name }]);
});

test("a path of another form is refused, and not repeated", () => {
  expect(databaseOf(["shop"])).toBe("shop");
  expect(objectOf(["shop", "orders"])).toEqual({ database: "shop", name: "orders" });
  for (const container of [[], [""], ["a", "b"], ["a\0"], ["\ud800"], ["x".repeat(256)]]) {
    expect(() => databaseOf(container)).toThrow("This is not the path of an object of the tree. Nothing was sent.");
  }
  for (const path of [[], ["a"], ["a", ""], ["", "b"], ["a", "b", "c"], ["a", "b\0"]]) {
    expect(() => objectOf(path)).toThrow("This is not the path of an object of the tree. Nothing was sent.");
  }
  expect(isName("x".repeat(255))).toBe(true);
});
