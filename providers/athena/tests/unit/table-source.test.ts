/** A table's source: the catalog's description as JSON, bounded, and where its statement is read. */
import { expect, test } from "bun:test";
import { SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import { readSource } from "../../src/table-source";
import { scripted } from "../helpers/scripted";

const PATH = ["AwsDataCatalog", "shop", "people"];

function on(TableMetadata: Readonly<Record<string, unknown>>) {
  const { send, requests } = scripted({ GetTableMetadata: { TableMetadata } });
  const catalogTypes = new Map([["AwsDataCatalog", "GLUE"]]);
  return { scope: { send, workgroup: "team", database: undefined, catalogTypes }, requests };
}

test("is the description as Athena sent it, and names the statement of its kind", async () => {
  const table = { Name: "people", Parameters: { location: "s3://data/people/" } };
  const { scope, requests } = on(table);
  const source = await readSource(scope, PATH, "table");
  expect(source).toEqual({
    path: PATH,
    kind: "table",
    parts: [
      {
        id: "description",
        label: "Description",
        text: JSON.stringify(table, null, 2),
        language: "json",
        form: "partial",
        origin: "rendered",
      },
      {
        id: "statement",
        label: "Statement",
        unavailable: "The description is Athena's own. SHOW CREATE TABLE in the editor answers the statement.",
        statement: true,
      },
    ],
  });
  expect((await readSource(scope, PATH, "view")).parts[1]).toMatchObject({
    unavailable: "The description is Athena's own. SHOW CREATE VIEW in the editor answers the statement.",
  });
  expect(requests.map(({ operation }) => operation)).toEqual(["GetTableMetadata", "GetTableMetadata"]);
});

test("a description over the bound is cut and says so", async () => {
  const { scope } = on({ Name: "people", Parameters: { text: "x".repeat(SOURCE_CHARACTER_LIMIT) } });
  expect((await readSource(scope, PATH, "table")).parts[0]).toMatchObject({
    truncated: { limit: SOURCE_CHARACTER_LIMIT },
  });
});

test("a description that only its indentation takes over the bound is shown without one, and one at the bound with it", async () => {
  const nested = (depth: number, width: number): unknown =>
    depth === 0 ? Array.from({ length: width }, () => 1) : [nested(depth - 1, width)];
  const textOf = async (table: Readonly<Record<string, unknown>>) =>
    (await readSource(on(table).scope, PATH, "table")).parts[0] as {
      readonly text: string;
      readonly truncated?: object;
    };
  const deep = { Name: "people", Parameters: nested(150, 20_000) };
  expect(await textOf(deep)).toMatchObject({ text: JSON.stringify(deep) });
  expect((await textOf(deep)).truncated).toBeUndefined();
  const table = (length: number) => ({
    Name: 'a \\" [{,:',
    Parameters: { a: [], b: {}, c: [1, { d: null }] },
    t: "x".repeat(length),
  });
  const longest = SOURCE_CHARACTER_LIMIT - JSON.stringify(table(0), null, 2).length;
  expect((await textOf(table(longest))).text).toBe(JSON.stringify(table(longest), null, 2));
  expect((await textOf(table(longest + 1))).text).toBe(JSON.stringify(table(longest + 1)));
});
