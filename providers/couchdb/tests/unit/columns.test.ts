/** The columns of rows that share no schema: their order, what a later part adds, and their bounds. */
import { expect, test } from "bun:test";
import { createColumns } from "../../src/columns";

test("are the members in the order they are seen, each once", () => {
  const columns = createColumns();
  expect(columns.add([{ b: 1 }, { a: 1, b: 2 }])).toEqual([{ name: "b" }, { name: "a" }]);
  expect(columns.add([{ a: 1 }])).toEqual([]);
  expect(columns.add([{ constructor: 1 }])).toEqual([{ name: "constructor" }]);
  expect(columns.names()).toEqual(["b", "a", "constructor"]);
});

test("a field with an empty name has a column of its own name, beside a field that is called so", () => {
  const columns = createColumns();
  expect(columns.add([{ "": 1, "(No column name)": 2 }]).map(({ name }) => name)).toEqual([
    "(No column name)",
    "(No column name) (2)",
  ]);
  expect(columns.names()).toEqual(["", "(No column name)"]);
});

test("are at most 1,000", () => {
  const wide = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`f${at}`, 1]));
  expect(createColumns().add([wide(1_000)])).toHaveLength(1_000);
  expect(() => createColumns().add([wide(1_001)])).toThrow(
    "These documents have more than 1,000 different fields. Name the ones to read in fields.",
  );
});

test("a field whose name is longer than 1,000 characters has none, and the first document with one is counted", () => {
  const columns = createColumns();
  const long = "n".repeat(1_001);
  expect(columns.add([{ ["n".repeat(1_000)]: 1 }])).toHaveLength(1);
  expect(columns.leftOut()).toBe(0);
  expect(columns.add([{ a: 1, [long]: 1, [`${long}2`]: 1 }, { [long]: 1 }])).toEqual([{ name: "a" }]);
  expect(columns.leftOut()).toBe(2);
  expect(columns.names()).toHaveLength(2);
});
