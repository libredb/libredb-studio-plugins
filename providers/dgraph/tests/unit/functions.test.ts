/** The queries a click writes, which the reader of the package finds bounded and one block. */
import { describe, expect, test } from "bun:test";
import { DGRAPH_FUNCTIONS } from "../../src/functions";
import { readText } from "../../src/reading";

const { dgraphTable, dgraphSelect, dgraphRowAction } = DGRAPH_FUNCTIONS.dgraph;

test("a click on a type reads its first nodes with every field, each edge bounded", () => {
  expect(dgraphTable(["film/Show"])).toBe(
    "{\n  nodes(func: type(<film/Show>), first: 100) {\n    uid\n    dgraph.type\n    expand(_all_) (first: 10) { uid }\n  }\n}",
  );
});

describe("the query to write on from", () => {
  const select = (...columns: readonly (readonly [string, string])[]) =>
    dgraphSelect(
      ["Person"],
      columns.map(([name, type]) => ({ name, type })),
    );

  test("names each field as it is read", () => {
    const text = select(
      ["uid", "uid"],
      ["name", "string @lang"],
      ["friend", "[uid]"],
      ["boss", "uid"],
      ["~friend", "[uid]"],
      ["a b", "int"],
    );
    expect(text?.split("\n").slice(2, -2)).toEqual([
      "    uid",
      "    dgraph.type",
      "    <name>",
      "    <friend> (first: 10) { uid }",
      "    <boss> (first: 10) { uid }",
      // Behind a sign that stands outside of the brackets Dgraph reads the edge itself.
      "    <~friend> (first: 10) { uid }",
    ]);
  });

  test("names at most 20, and every field where it knows none", () => {
    const many = Array.from({ length: 30 }, (_, at) => [`f${at}`, "int"] as const);
    expect(select(...many)).toContain("<f19>");
    expect(select(...many)).not.toContain("<f20>");
    expect(select(["uid", "uid"])).toBe(dgraphTable(["Person"]));
  });
});

test("the actions of a row", () => {
  const write = (kind: string, action: string) => dgraphRowAction(["age"], action, { kind });
  expect(write("predicate", "nodes")).toBe("{ nodes(func: has(<age>), first: 100) { uid dgraph.type <age> } }");
  expect(write("edge", "nodes")).toBe(
    "{ nodes(func: has(<age>), first: 100) { uid dgraph.type <age> (first: 10) { uid } } }",
  );
  expect(write("type", "count")).toBe("{ nodes(func: type(<age>)) { count(uid) } }");
  expect(write("predicate", "count")).toBe("{ nodes(func: has(<age>)) { count(uid) } }");
  expect(() => write("type", "nodes")).toThrow("no such action");
  expect(() => write("edge", "drop")).toThrow("no such action");
});

test.each(["a b", 'a"b', "a>) { uid } }", "a\u202eb", ""])("%j gets no query", (name) => {
  expect(dgraphTable([name])).toBeNull();
  expect(dgraphSelect([name], [])).toBeNull();
  expect(dgraphRowAction([name], "count", { kind: "type" })).toBeNull();
});

test("each query is one block that names what it reads", () => {
  for (const text of [dgraphTable(["P"]), dgraphRowAction(["age"], "nodes", { kind: "predicate" })]) {
    expect(readText(text ?? "")).toMatchObject({ blocks: 1, opensOrder: false });
  }
});
