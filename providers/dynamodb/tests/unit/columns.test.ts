/** The columns of items that share no schema: their order, the ones a later page adds, and their bound. */
import { expect, test } from "bun:test";
import { createColumns } from "../../src/columns";
import { DynamodbError } from "../../src/errors";

test("the names come in code point order, a later page's after them", () => {
  const columns = createColumns();
  expect(
    columns.add([
      { b: {}, "a.b": {} },
      { B: {}, a: {} },
    ]),
  ).toEqual([{ name: "B" }, { name: "a" }, { name: "a.b" }, { name: "b" }]);
  expect(columns.add([{ a: {} }])).toEqual([]);
  expect(columns.add([{ z: {}, a: {}, c: {}, "\u{1f600}": {}, "\uffff": {} }])).toEqual([
    { name: "c" },
    { name: "z" },
    { name: "\uffff" },
    { name: "\u{1f600}" },
  ]);
  expect(columns.names()).toEqual(["B", "a", "a.b", "b", "c", "z", "\uffff", "\u{1f600}"]);
});

test("an item with a member named like the prototype has that column", () => {
  expect(createColumns().add([JSON.parse('{"__proto__": {"S": "x"}}')])).toEqual([{ name: "__proto__" }]);
});

test("more than 1,000 are refused, with what to write", () => {
  const item = (from: number, count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, at) => [`a${from + at}`, {}]));
  const columns = createColumns();
  expect(columns.add([item(0, 1_000)])).toHaveLength(1_000);
  expect(columns.add([item(0, 1_000)])).toEqual([]);
  expect(() => columns.add([item(1_000, 1)])).toThrow(DynamodbError);
  expect(() => createColumns().add([item(0, 1_001)])).toThrow(
    "These items have more than 1,000 different attributes. Name the ones to read in ProjectionExpression, or in the SELECT list.",
  );
});
