/** The columns of documents that share no schema. */
import { expect, test } from "bun:test";
import { createColumns } from "../../src/columns";
import { MeilisearchError } from "../../src/errors";

const names = (columns: readonly { readonly name: string }[]) => columns.map(({ name }) => name);

test("a field is a column where it is first seen, in the document's order, and once", () => {
  const columns = createColumns("fields");
  const first = [
    { id: 1, b: 1 },
    { id: 2, a: 1 },
  ];
  expect(names(columns.add(first))).toEqual(["id", "b", "a"]);
  expect(columns.add([{ a: 1, id: 1 }])).toEqual([]);
  expect(names(columns.add([{ c: 1 }]))).toEqual(["c"]);
  expect(columns.names()).toEqual(["id", "b", "a", "c"]);
});

test("what the server says of a hit stands behind the fields of its batch", () => {
  const columns = createColumns("attributesToRetrieve");
  const hits = [{ id: 1, _formatted: {}, _rankingScore: 1 }, { late: 1 }];
  expect(names(columns.add(hits))).toEqual(["id", "late", "_formatted", "_rankingScore"]);
  expect(names(columns.add([{ _geoDistance: 1, _geo: {}, z: 1 }]))).toEqual(["_geo", "z", "_geoDistance"]);
});

test("a name of the prototype is a column like any other", () => {
  const document = JSON.parse('{"__proto__":1,"constructor":2,"toString":3}') as object;
  expect(names(createColumns("fields").add([document as never]))).toEqual(["__proto__", "constructor", "toString"]);
});

test("a thousand columns are taken, and one more is refused with the member that narrows them", () => {
  const wide = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`f${at}`, at]));
  expect(createColumns("fields").add([wide(1_000)])).toHaveLength(1_000);
  expect(() => createColumns("fields").add([wide(1_001)])).toThrow(MeilisearchError);
  expect(() => createColumns("attributesToRetrieve").add([wide(1_000), { more: 1 }])).toThrow(
    "These documents have more than 1,000 different fields. Name the ones to read in attributesToRetrieve.",
  );
});
