/** The columns of documents that may each have fields of their own. */
import { expect, test } from "bun:test";
import { createColumns } from "../../src/columns";

const names = (columns: readonly { readonly name: string }[]) => columns.map(({ name }) => name);

test("the id stands first and what is said of a hit last, whatever order they are seen in", () => {
  const columns = createColumns();
  const rows = [
    { _curated: true, _text_match: 1, title: "x", id: "1" },
    { _highlight: {}, year: 5, id: "2" },
  ];
  expect(names(columns.add(rows))).toEqual(["id", "title", "year", "_highlight", "_text_match", "_curated"]);
  expect(columns.names()).toEqual(["id", "title", "year", "_highlight", "_text_match", "_curated"]);
});

test("a later part brings the fields that were not seen, behind the others", () => {
  const columns = createColumns();
  columns.add([{ id: "1", a: 1 }]);
  expect(names(columns.add([{ id: "2", b: 1, a: 2 }, { _vector_distance: 1 }]))).toEqual(["b", "_vector_distance"]);
  expect(columns.add([{ id: "3" }])).toEqual([]);
  expect(columns.names()).toEqual(["id", "a", "b", "_vector_distance"]);
});

test("more than 1,000 are refused, with the way on", () => {
  const columns = createColumns();
  const wide = (count: number, from = 0) =>
    Object.fromEntries(Array.from({ length: count }, (_, at) => [`f${from + at}`, 1]));
  expect(columns.add([wide(1_000)])).toHaveLength(1_000);
  expect(() => columns.add([wide(1, 1_000)])).toThrow(
    "These documents have more than 1,000 different fields. Name the ones to read in include_fields, or leave some out with exclude_fields.",
  );
  expect(columns.names()).toHaveLength(1_000);
});
