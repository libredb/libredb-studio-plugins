/** What stands behind a table and a view. */
import { expect, test } from "bun:test";
import { SCHEMAS, table, view } from "../helpers/metadata";
import { callContext } from "../helpers/served";
import { session, type TestSession } from "../helpers/session";

interface Part {
  readonly id: string;
  readonly text?: string;
  readonly unavailable?: string;
  readonly language?: string;
}

const partsOf = async (from: TestSession, name: string, kind: string) =>
  (await from.provider.objects?.source?.(from.handle, { path: ["shop", name], kind }, callContext()))
    ?.parts as unknown as readonly [Part, ...Part[]];

test("a table has its metadata without the log, and its schema a line for each column", async () => {
  const properties = { owner: "ada", password: "planted" };
  const refs = { main: { "snapshot-id": 1_004, type: "branch" }, old: { "snapshot-id": 1_001, type: "tag" } };
  const one = await session({
    world: { shop: { tables: { orders: table(5, { properties, refs }), bare: table(0, { schemas: [] }) } } },
  });
  const [metadata, schema] = await partsOf(one, "orders", "table");
  const shown = JSON.parse(metadata.text ?? "") as { metadata: Record<string, unknown> };
  expect(shown.metadata["snapshots"]).toMatchObject([{ "snapshot-id": 1_001 }, { "snapshot-id": 1_004 }]);
  expect(shown.metadata["snapshot-log"]).toBeUndefined();
  expect(shown.metadata["properties"]).toEqual({ owner: "ada", password: "(withheld)" });
  expect(schema?.text?.split("\n")).toEqual([
    "id: long, required, the order's number",
    "placed: timestamptz",
    "price: decimal(10, 2)",
    "customer: struct<city: string>",
    "tags: list<string>",
    "extra: map<string, int>",
  ]);
  const [, none] = await partsOf(one, "bare", "table");
  expect(none).toMatchObject({ unavailable: "This table has no column." });
});

test("an id past 2^53 keeps its digits in the metadata", async () => {
  const one = await session();
  const text = JSON.stringify(table(1)).replaceAll(/:1000([,}])/g, ":9007199254740993$1");
  one.server.take = () => ({ body: text });
  const [metadata] = await partsOf(one, "orders", "table");
  expect(metadata.text).toContain('"current-snapshot-id": 9007199254740993');
});

test("a view has its SQL in each dialect, or says that it has none", async () => {
  const versions = [
    {
      "version-id": 2,
      representations: [
        { type: "sql", sql: "SELECT 1" },
        { type: "sql", sql: " ", dialect: "trino" },
        { type: "plan", dialect: "x" },
      ],
    },
  ];
  const views = { one: view({ versions }), none: view({ versions: [], schemas: [SCHEMAS[0]] }) };
  const from = await session({ world: { shop: { views } } });
  const parts = await partsOf(from, "one", "view");
  expect(parts.map(({ id }) => id)).toEqual(["sql-1", "metadata"]);
  expect(parts[0]).toMatchObject({ label: "SQL", text: "SELECT 1", language: "sql" });
  const [none] = await partsOf(from, "none", "view");
  expect(none).toMatchObject({ unavailable: "This view has no SQL, only another form." });
});
