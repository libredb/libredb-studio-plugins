/** An object's source: the definition Unity Catalog holds, and its description without what names people and secrets. */
import { expect, test } from "bun:test";
import type { JsonObject } from "../../src/client";
import { readSource } from "../../src/table-source";
import { scripted } from "../helpers/scripted";

async function source(kind: string, object: JsonObject) {
  const { send, requests } = scripted({ table: object, volume: object, function: object });
  const { parts } = await readSource({ send, catalog: undefined, schema: undefined }, ["main", "sales", "x"], kind);
  return { parts, operation: requests[0]?.operation };
}
const PRIVATE = {
  owner: "somebody@example.com",
  created_by: "somebody@example.com",
  updated_by: "somebody@example.com",
  metastore_id: "m",
  table_id: "t",
  storage_credential_name: "c",
  access_point: "a",
};

test("a table's is its description, without who made it, the ids and what signs its address", async () => {
  const { parts, operation } = await source("table", {
    name: "x",
    ...PRIVATE,
    storage_location: "abfss://files@account.example/a?sig=x#y",
    properties: { source: "https://user:word@host.example/a?token=x", note: "a?b" },
    columns: [{ name: "id", type_text: "bigint", type_json: "{}" }],
  });
  expect(operation).toBe("table");
  const [description, definition] = parts;
  expect(description).toMatchObject({ id: "description", language: "json", form: "partial", origin: "rendered" });
  expect(JSON.parse((description as { text: string }).text)).toEqual({
    name: "x",
    storage_location: "abfss://files@account.example/a",
    properties: { source: "https://host.example/a", note: "a?b" },
    columns: [{ name: "id", type_text: "bigint" }],
  });
  expect(definition).toMatchObject({ statement: true, unavailable: expect.stringContaining("as a billed one") });
});

test("a view's is its query, and one Databricks does not state says how to see it", async () => {
  for (const kind of ["view", "materialized-view", "streaming-table", "metric-view"]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
    const { parts } = await source(kind, { name: "x", view_definition: "SELECT 1", ...PRIVATE });
    expect(parts[0]).toEqual({
      id: "definition",
      label: "Definition",
      text: "SELECT 1",
      language: "sql",
      form: "partial",
      origin: "stored",
    });
    expect((parts[1] as { text: string }).text).not.toContain("SELECT 1");
  }
  const { parts } = await source("view", { name: "x" });
  expect(parts[0]).toMatchObject({ unavailable: expect.stringContaining("SHOW CREATE TABLE") });
});

test("a function's is its body, in its language", async () => {
  const sql = await source("function", { name: "x", routine_body: "SQL", routine_definition: "a + 1" });
  expect(sql.operation).toBe("function");
  expect(sql.parts[0]).toMatchObject({ text: "a + 1", language: "sql" });
  const other = await source("function", { name: "x", routine_body: "EXTERNAL", routine_definition: "return a" });
  expect(other.parts[0]).toMatchObject({ text: "return a", language: "plaintext" });
  expect((await source("function", { name: "x" })).parts[0]).toMatchObject({
    unavailable: "Databricks states no definition here.",
  });
});

test("a volume's is its description", async () => {
  const { parts, operation } = await source("volume", { name: "x", volume_id: "v", volume_type: "MANAGED" });
  expect(operation).toBe("volume");
  expect(JSON.parse((parts[0] as { text: string }).text)).toEqual({ name: "x", volume_type: "MANAGED" });
});
