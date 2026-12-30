/** An object's source: what Dremio states of a table, the text of a view and of a function, and what is left out. */
import { expect, test } from "bun:test";
import type { JsonObject } from "../../src/answer";
import { readSource } from "../../src/table-source";
import { scripted } from "../helpers/scripted";

const PATH = ["lake", '"a b"', "t"];
async function source(kind: string, stated: JsonObject) {
  const { send } = scripted({ entry: { path: ["lake", "a b", "t"], ...stated } });
  const { parts } = await readSource({ send, context: undefined }, PATH, kind);
  expect(parts).toHaveLength(1);
  return parts[0];
}

test("of a table is what Dremio states of it, without its ids, its owner and its columns", async () => {
  const part = await source("table", {
    entityType: "dataset",
    id: "an-id",
    tag: "a-tag",
    type: "PHYSICAL_DATASET",
    owner: { ownerId: "x" },
    accessControlList: {},
    permissions: ["READ"],
    format: { type: "Iceberg", location: "file:///lake/t" },
    fields: [
      { name: "id", type: { name: "INTEGER" }, isSorted: true },
      { name: "day", type: { name: "DATE" }, isPartitioned: true },
      1,
    ],
  });
  if (part === undefined || !("text" in part)) throw new Error("no text");
  expect(part).toMatchObject({ language: "json", form: "partial", origin: "rendered" });
  expect(JSON.parse(part.text as string)).toEqual({
    path: ["lake", "a b", "t"],
    type: "PHYSICAL_DATASET",
    format: { type: "Iceberg", location: "file:///lake/t" },
    partitionColumns: ["day"],
    sortColumns: ["id"],
  });
});

test.each([
  ["view", { sql: "SELECT 1" }, "SELECT 1"],
  ["view", { sql: " SELECT 1\n", sqlContext: ["lake", "a b"] }, '-- Context: lake."a b"\nSELECT 1'],
  ["function", { functionBody: "SELECT x", functionArgList: '"x" INTEGER', returnType: "INTEGER" }, '-- ("x" INTEGER) RETURNS INTEGER\nSELECT x'],
])("of a %s is its text", async (kind, stated, text) => {
  expect(await source(kind, stated)).toMatchObject({ text, language: "sql", form: "partial", origin: "stored" });
}); // prettier-ignore

test.each(["view", "function"])("of a %s without a text says so", async (kind) => {
  expect(await source(kind, { sql: "", functionBody: 1 })).toEqual({
    id: "definition",
    label: "Definition",
    unavailable: `Dremio states no text for this ${kind} here.`,
  });
});
