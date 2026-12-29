/** The tree from Unity Catalog's answers: paths, kinds, counts and columns, and what a list that is too long says. */
import { describe, expect, test } from "bun:test";
import type { JsonObject } from "../../src/client";
import { countObjects, describeAll, describeOne, listContainers, listObjects, type TreeScope } from "../../src/objects";
import { refused, scripted } from "../helpers/scripted";

type Replies = Parameters<typeof scripted>[0];
function on(replies: Replies, scope: Partial<TreeScope> = {}) {
  const { send, requests } = scripted(replies);
  return { requests, scope: { send, catalog: undefined, schema: undefined, ...scope } };
}
const SALES = ["main", "sales"];
const table = (name: string, table_type?: string, more: JsonObject = {}): JsonObject => ({ name, table_type, ...more });

describe("the containers", () => {
  test("are the catalogs and their schemas, sorted, the connection's own marked", async () => {
    const { scope, requests } = on(
      {
        catalogs: { catalogs: [{ name: "main" }, { name: "Dev" }] },
        schemas: { schemas: [{ name: "sales" }, { name: "a" }] },
      },
      { catalog: "main", schema: "sales" },
    );
    expect(await listContainers(scope)).toEqual([
      { path: ["Dev"], name: "Dev", level: 0 },
      { path: ["main"], name: "main", level: 0, isSessionDefault: true },
    ]);
    expect(await listContainers(scope, ["main"])).toEqual([
      { path: ["main", "a"], name: "a", level: 1 },
      { path: SALES, name: "sales", level: 1, isSessionDefault: true },
    ]);
    expect(await listContainers(scope, ["dev"])).not.toContainEqual(
      expect.objectContaining({ isSessionDefault: true }),
    );
    expect(requests.map(({ query }) => query)).toEqual([
      { max_results: "0" },
      { catalog_name: "main", max_results: "0" },
      { catalog_name: "dev", max_results: "0" },
    ]);
    await expect(listContainers(scope, SALES)).rejects.toMatchObject({ kind: "refused-before-send" });
  });

  test("whose name cannot stand in a full name are left out", async () => {
    const names = ["a.b", "a/b", "a b", "", "a\n", "ok", "ünï", null];
    const { scope } = on({ catalogs: { catalogs: names.map((name) => ({ name })) } });
    expect((await listContainers(scope)).map(({ name }) => name)).toEqual(["ok", "ünï"]);
    await expect(listContainers(scope, ["a.b"])).rejects.toMatchObject({ kind: "refused-before-send" });
  });
});

describe("a list", () => {
  const paged = (pages: readonly (readonly string[])[]): Replies => ({
    catalogs: ({ query }) => {
      const at = Number(query?.page_token ?? 0);
      return {
        catalogs: pages[at]!.map((name) => ({ name })),
        ...(at + 1 < pages.length ? { next_page_token: String(at + 1) } : {}),
      };
    },
  });

  test("goes on behind a part that is empty", async () => {
    const { scope } = on(paged([["a"], [], [], ["b"]]));
    expect((await listContainers(scope)).map(({ name }) => name)).toEqual(["a", "b"]);
  });

  test("that never ends is given up", async () => {
    const { scope, requests } = on(paged(Array.from({ length: 200 }, () => [])));
    await expect(listContainers(scope)).rejects.toThrow("100 parts of a list in a row without an entry");
    expect(requests).toHaveLength(100);
    const turns = on({
      catalogs: ({ query }) => ({ catalogs: [{ name: "a" }], next_page_token: query?.page_token === "x" ? "y" : "x" }),
    });
    await expect(listContainers(turns.scope)).rejects.toMatchObject({ kind: "connection" });
    expect(turns.requests.length).toBeLessThan(5);
  });

  test("that is longer than the tree shows says so", async () => {
    const { scope } = on({ catalogs: { catalogs: Array.from({ length: 1_001 }, (_, at) => ({ name: `c${at}` })) } });
    await expect(listContainers(scope)).rejects.toThrow("more than 1,000 catalogs, more than the tree lists.");
  });

  test("of another form is not Databricks'", async () => {
    for (const body of [{ catalogs: {} }, { catalogs: [1] }, { catalogs: [], next_page_token: 1 }]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      await expect(listContainers(on({ catalogs: body }).scope)).rejects.toThrow("not Databricks' own");
    }
  });
});

describe("the objects of a schema", () => {
  const TABLES = [
    table("orders", "MANAGED"),
    table("files", "EXTERNAL"),
    table("other", "FOREIGN"),
    table("copy", "MANAGED_SHALLOW_CLONE"),
    table("new", "A_TYPE_OF_TOMORROW"),
    table("none"),
    table("v", "VIEW"),
    table("mv", "MATERIALIZED_VIEW"),
    table("st", "STREAMING_TABLE"),
    table("m", "METRIC_VIEW"),
    table("a.b", "MANAGED"),
  ];
  const ALL: Replies = {
    tables: { tables: TABLES },
    volumes: { volumes: [{ name: "raw" }] },
    functions: { functions: [{ name: "f" }, { name: "g" }] },
  };

  test("are counted by their kind, with one list for each three of them", async () => {
    const { scope, requests } = on(ALL);
    expect(await countObjects(scope, SALES)).toEqual({
      table: { count: 6 },
      view: { count: 1 },
      "materialized-view": { count: 1 },
      "streaming-table": { count: 1 },
      "metric-view": { count: 1 },
      volume: { count: 1 },
      function: { count: 2 },
    });
    expect(requests.map(({ operation }) => operation).sort()).toEqual(["functions", "tables", "volumes"]);
    expect(requests.find(({ operation }) => operation === "tables")?.query).toEqual({
      catalog_name: "main",
      schema_name: "sales",
      omit_columns: "true",
      omit_properties: "true",
      omit_username: "true",
      max_results: "0",
    });
  });

  test("of a list the token may not read, or that is too long, have no count, and the others have", async () => {
    const long = { tables: Array.from({ length: 10_001 }, (_, at) => table(`t${at}`)) };
    const { scope } = on({ ...ALL, volumes: refused(403, "volumes"), tables: long });
    const counts = await countObjects(scope, SALES);
    expect(counts.volume).toEqual({ unavailable: expect.stringContaining("This token may not list volumes.") });
    expect(counts.table).toEqual({ unavailable: "This schema has more than 10,000 tables, more than the tree lists." });
    expect(counts.function).toEqual({ count: 2 });
    await expect(countObjects(on({ ...ALL, volumes: refused(401, "volumes") }).scope, SALES)).rejects.toMatchObject({
      kind: "authentication",
    });
  });

  test("are listed one kind at a time", async () => {
    const { scope } = on(ALL);
    expect(await listObjects(scope, SALES, "view")).toEqual([{ path: [...SALES, "v"], name: "v", kind: "view" }]);
    expect((await listObjects(scope, SALES, "table")).map(({ name }) => name)).toEqual([
      "copy",
      "files",
      "new",
      "none",
      "orders",
      "other",
    ]);
    expect(await listObjects(scope, SALES, "volume")).toEqual([
      { path: [...SALES, "raw"], name: "raw", kind: "volume" },
    ]);
    expect((await listObjects(scope, SALES, "function")).map(({ kind }) => kind)).toEqual(["function", "function"]);
    await expect(listObjects(scope, ["main"], "table")).rejects.toMatchObject({ kind: "refused-before-send" });
  });
});

const ORDERS = table("orders", "MANAGED", {
  columns: [
    { name: "total", type_text: "decimal(10,2)", type_name: "DECIMAL", position: 2, nullable: true },
    { name: "id", type_text: "bigint", position: 0, nullable: false },
    { name: "customer", type_text: "bigint", position: 1 },
  ],
  table_constraints: [
    { primary_key_constraint: { name: "pk", child_columns: ["id"] } },
    {
      foreign_key_constraint: {
        name: "fk",
        child_columns: ["customer"],
        parent_table: "main.crm.customers",
        parent_columns: ["id"],
      },
    },
    { foreign_key_constraint: { name: "half", child_columns: ["a", "b"], parent_table: "a", parent_columns: ["c"] } },
    { named_table_constraint: { name: "x" } },
    1,
  ],
});

describe("a description", () => {
  test("has the columns in their order and the keys the table states", async () => {
    const { scope, requests } = on({ table: ORDERS });
    expect(await describeOne(scope, [...SALES, "orders"])).toEqual({
      path: [...SALES, "orders"],
      columns: [
        { name: "id", type: "bigint", nullable: false, isPrimary: true },
        { name: "customer", type: "bigint", nullable: true, isPrimary: false },
        { name: "total", type: "decimal(10,2)", nullable: true, isPrimary: false },
      ],
      indexes: [],
      foreignKeys: [
        {
          columnName: "customer",
          referencedTable: "main.crm.customers",
          referencedPath: ["main", "crm", "customers"],
          referencedColumn: "id",
        },
        { columnName: "a", referencedTable: "a", referencedColumn: "c" },
      ],
    });
    expect(requests).toEqual([{ operation: "table", parts: ["main.sales.orders"] }]);
  });

  test("of a path that names something else is refused before it is sent", async () => {
    const { scope, requests } = on({ table: ORDERS });
    for (const path of [SALES, [...SALES, "a.b"], [...SALES, "a", "b"], [...SALES, ""], ["main", "sales/..", "a"]]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      await expect(describeOne(scope, path)).rejects.toMatchObject({ kind: "refused-before-send" });
    }
    expect(requests).toEqual([]);
  });

  test("of many tables is one list, in parts, cut where it is told to be", async () => {
    const { scope, requests } = on({
      tables: ({ query }) =>
        query?.page_token === undefined
          ? { tables: [ORDERS, table("v", "VIEW")], next_page_token: "2" }
          : { tables: [table("a", "MANAGED", { columns: [] }), table("b", "MANAGED")] },
    });
    const { details, truncated } = await describeAll(scope, SALES, "table");
    expect(details.map(({ path }) => path.at(-1))).toEqual(["a", "b", "orders"]);
    expect(truncated).toBeUndefined();
    expect(requests).toHaveLength(2);
    expect(requests[0]?.query).not.toHaveProperty("omit_columns");
    expect((await describeAll(scope, SALES, "table", 2)).truncated).toEqual({
      limit: 2,
      reason: "The first 2 that Unity Catalog listed are described.",
    });
    expect((await describeAll(scope, SALES, "table", 3)).truncated).toBeUndefined();
  });

  test("of more columns than a table has is refused", async () => {
    const columns = Array.from({ length: 100_001 }, () => ({ name: "a" }));
    await expect(
      describeOne(on({ table: table("a", "MANAGED", { columns }) }).scope, [...SALES, "a"]),
    ).rejects.toMatchObject({ kind: "byte-budget-refusal" });
  });
});
