/** The columns of records that share no schema: their names, their order, what a later part adds, and their bounds. */
import { expect, test } from "bun:test";
import { columnOf, createColumns, hasColumn, ownColumns } from "../../src/columns";

const row = (...names: string[]) => new Map(names.map((name) => [name, 1]));

test("a record's own parts come first, those that were asked for", () => {
  expect(ownColumns(new Set(), false)).toEqual(["id"]);
  const all = new Set(["uris", "embeddings", "metadatas", "documents", "distances"]);
  expect(ownColumns(all, true)).toEqual(["query", "id", "distance", "document", "uri", "embedding"]);
});

test("no two keys share a column, and no key takes that of a record's own part", () => {
  const keys = ["query", "id", "distance", "document", "uri", "embedding", "", "metadata.", "metadata.id", "lang"];
  const names = keys.map(columnOf);
  expect(names).toEqual([
    ...["metadata.query", "metadata.id", "metadata.distance", "metadata.document", "metadata.uri"],
    ...["metadata.embedding", "metadata.", "metadata.metadata.", "metadata.metadata.id", "lang"],
  ]);
  expect(new Set(names).size).toBe(keys.length);
  for (const key of ["__proto__", "constructor", "Id"]) expect(columnOf(key)).toBe(key);
});

test("the keys a part brings are sorted by their characters, and a later part adds its own behind them", () => {
  const columns = createColumns(["id"]);
  expect(columns.add([row("id", "b"), row("a", "B", "b")])).toEqual([{ name: "B" }, { name: "a" }, { name: "b" }]);
  expect(columns.add([row("a")])).toEqual([]);
  expect(columns.add([row("aa", "constructor", "__proto__")]).map(({ name }) => name)).toEqual([
    "__proto__",
    "aa",
    "constructor",
  ]);
  expect(columns.names()).toEqual(["id", "B", "a", "b", "__proto__", "aa", "constructor"]);
});

test("are at most 1,000, and a key of more than 1,000 characters has none", () => {
  const wide = (count: number) => [row(...Array.from({ length: count }, (_, at) => `f${at}`))];
  expect(createColumns(["id"]).add(wide(999))).toHaveLength(999);
  expect(() => createColumns(["id"]).add(wide(1_000))).toThrow(
    "These records have more than 1,000 different metadata keys. Leave metadatas out of include.",
  );
  expect([hasColumn("k".repeat(1_000)), hasColumn("k".repeat(1_001))]).toEqual([true, false]);
});
