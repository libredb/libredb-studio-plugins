/** The tree's calls: what each asks for, what it makes of the answers, and what it does not open. */
import { describe, expect, test } from "bun:test";
import type { JsonObject } from "../../src/client";
import {
  countObjects,
  describeAll,
  describeOne,
  kindOf,
  listContainers,
  listObjects,
  type TreeScope,
} from "../../src/objects";
import { refused, scripted } from "../helpers/scripted";

const GLUE = { DataCatalogsSummary: [{ CatalogName: "AwsDataCatalog", Type: "GLUE" }] };
const SHOP = ["AwsDataCatalog", "shop"];
const PEOPLE = {
  Name: "people",
  TableType: "EXTERNAL_TABLE",
  Columns: [
    { Name: "id", Type: "bigint", Comment: "the key" },
    { Name: "tags", Type: "array<string>" },
    { Name: "odd" },
  ],
  PartitionKeys: [{ Name: "year", Type: "int" }],
  Parameters: { location: "s3://data/people/" },
};
const TABLES = [
  PEOPLE,
  { Name: "adults", TableType: "VIRTUAL_VIEW", Columns: [{ Name: "id", Type: "bigint" }] },
  { Name: "B", TableType: null },
  { Name: "a.b" },
];

function on(replies: Parameters<typeof scripted>[0], database?: string) {
  const { send, requests } = scripted({ ListDataCatalogs: GLUE, ...replies });
  const scope: TreeScope = { send, workgroup: "team", database, catalogTypes: new Map() };
  return { scope, requests, asked: () => requests.map(({ operation, body }) => [operation, body]) };
}

/** `items` as the API pages them, `size` for each request. */
const paged =
  (member: string, items: readonly unknown[], size = 50) =>
  ({ NextToken }: JsonObject): JsonObject => {
    const from = Number(NextToken ?? 0);
    const more = from + size < items.length;
    return { [member]: items.slice(from, from + size), ...(more ? { NextToken: String(from + size) } : {}) };
  };

describe("the data sources", () => {
  test("are listed to the end, sorted, with the default one marked", async () => {
    const listed = ["b", "AwsDataCatalog", "a"].map((CatalogName) => ({ CatalogName, Type: "GLUE" }));
    const { scope, asked } = on({ ListDataCatalogs: paged("DataCatalogsSummary", listed, 2) });
    expect(await listContainers(scope)).toEqual([
      { path: ["AwsDataCatalog"], name: "AwsDataCatalog", level: 0, isSessionDefault: true },
      { path: ["a"], name: "a", level: 0 },
      { path: ["b"], name: "b", level: 0 },
    ]);
    expect(asked()).toEqual([
      ["ListDataCatalogs", { MaxResults: 50, WorkGroup: "team" }],
      ["ListDataCatalogs", { MaxResults: 50, WorkGroup: "team", NextToken: "2" }],
    ]);
  });

  test.each(["LAMBDA", "HIVE", "FEDERATED", "", undefined])(
    "of the type %j are listed, and nothing of theirs is asked for",
    async (Type) => {
      const listed = { DataCatalogsSummary: [{ CatalogName: "dynamo", Type }] };
      const { scope, requests } = on({ ListDataCatalogs: listed });
      expect(await listContainers(scope)).toHaveLength(1);
      const calls = [
        () => listContainers(scope, ["dynamo"]),
        () => countObjects(scope, ["dynamo", "d"]),
        () => listObjects(scope, ["dynamo", "d"], "table"),
        () => describeOne(scope, ["dynamo", "d", "t"]),
        () => describeAll(scope, ["dynamo", "d"], "table"),
      ];
      for (const call of calls) {
        // oxlint-disable-next-line no-await-in-loop -- one call at a time, so a failure names it.
        await expect(call()).rejects.toMatchObject({
          kind: "query",
          message:
            'Listing this data source runs its Lambda function, which AWS bills, so Studio does not. Query it by name: "<data source>"."<database>"."<table>".',
        });
      }
      expect(requests.map(({ operation }) => operation)).toEqual(["ListDataCatalogs"]);
    },
  );

  test("are listed first for a path whose type is not known, and one that is gone is named so", async () => {
    const { scope, requests } = on({ ListDatabases: { DatabaseList: [] } });
    expect(await listContainers(scope, ["AwsDataCatalog"])).toEqual([]);
    expect(requests.map(({ operation }) => operation)).toEqual(["ListDataCatalogs", "ListDatabases"]);
    await expect(listContainers(scope, ["gone"])).rejects.toMatchObject({ kind: "query" });
    expect(requests).toHaveLength(3);
  });

  test("a listing that names a source no more forgets its type", async () => {
    const { scope } = on({ ListDataCatalogs: { DataCatalogsSummary: [] } });
    scope.catalogTypes.set("old", "GLUE");
    await listContainers(scope);
    expect([...scope.catalogTypes]).toEqual([]);
  });
});

describe("the databases", () => {
  const DatabaseList = ["shop", "Shop", "logs"].map((Name) => ({ Name }));

  test("are those of the data source, with the connection's marked", async () => {
    const { scope, asked } = on({ ListDatabases: { DatabaseList, NextToken: null } }, "shop");
    expect(await listContainers(scope, ["AwsDataCatalog"])).toEqual([
      { path: ["AwsDataCatalog", "Shop"], name: "Shop", level: 1 },
      { path: ["AwsDataCatalog", "logs"], name: "logs", level: 1 },
      { path: ["AwsDataCatalog", "shop"], name: "shop", level: 1, isSessionDefault: true },
    ]);
    expect(asked()[1]).toEqual(["ListDatabases", { CatalogName: "AwsDataCatalog", MaxResults: 50, WorkGroup: "team" }]);
  });

  test("of a name the connection does not mean are not marked", async () => {
    const replies = {
      ListDataCatalogs: { DataCatalogsSummary: [{ CatalogName: "other", Type: "GLUE" }] },
      ListDatabases: { DatabaseList },
    };
    const listed = await listContainers(on(replies, "shop").scope, ["other"]);
    expect(listed.filter(({ isSessionDefault }) => isSessionDefault)).toEqual([]);
  });

  test("a key without the right is told which one", async () => {
    const { scope } = on({ ListDatabases: refused("AccessDeniedException", "ListDatabases") });
    await expect(listContainers(scope, ["AwsDataCatalog"])).rejects.toMatchObject({
      kind: "permission",
      message: "This key may not list databases. Allow athena:ListDatabases and glue:GetDatabases. the server's text.",
    });
  });
});

describe("the tables and views", () => {
  test("are listed by their names and types alone", async () => {
    const { scope, asked } = on({ ListTableMetadata: paged("TableMetadataList", TABLES, 3) });
    expect(await listObjects(scope, SHOP, "table")).toEqual([
      { path: [...SHOP, "B"], name: "B", kind: "table" },
      { path: [...SHOP, "a.b"], name: "a.b", kind: "table" },
      { path: [...SHOP, "people"], name: "people", kind: "table" },
    ]);
    const body = {
      CatalogName: "AwsDataCatalog",
      DatabaseName: "shop",
      AttributesToGet: ["NAME", "TABLE_TYPE"],
      MaxResults: 50,
      WorkGroup: "team",
    };
    expect(asked().slice(1)).toEqual([
      ["ListTableMetadata", body],
      ["ListTableMetadata", { ...body, NextToken: "3" }],
    ]);
    expect((await listObjects(scope, SHOP, "view")).map(({ name }) => name)).toEqual(["adults"]);
  });

  test("are counted by one listing, and a count a key may not read says why", async () => {
    const { scope, requests } = on({ ListTableMetadata: { TableMetadataList: TABLES } });
    expect(await countObjects(scope, SHOP)).toEqual({ table: { count: 3 }, view: { count: 1 } });
    expect(requests).toHaveLength(2);
    const denied = on({ ListTableMetadata: refused("AccessDeniedException", "ListTableMetadata") });
    const unavailable =
      "This key may not list tables. Allow athena:ListTableMetadata and glue:GetTables. the server's text.";
    expect(await countObjects(denied.scope, SHOP)).toEqual({ table: { unavailable }, view: { unavailable } });
    await expect(
      countObjects(on({ ListTableMetadata: refused("MetadataException", "ListTableMetadata") }).scope, SHOP),
    ).rejects.toMatchObject({ kind: "query" });
  });

  test("a view is what the catalog marks so, and all else is a table", () => {
    expect(
      ["VIRTUAL_VIEW", "EXTERNAL_TABLE", "MANAGED_TABLE", null, undefined].map((TableType) => kindOf({ TableType })),
    ).toEqual(["view", "table", "table", "table", "table"]);
  });

  test("one is described by its columns and then those it is partitioned by", async () => {
    const { scope, asked } = on({ GetTableMetadata: { TableMetadata: PEOPLE } });
    const column = (name: string, type: string) => ({ name, type, nullable: true, isPrimary: false });
    expect(await describeOne(scope, [...SHOP, "people"])).toEqual({
      path: [...SHOP, "people"],
      columns: [column("id", "bigint"), column("tags", "array<string>"), column("odd", ""), column("year", "int")],
      indexes: [],
      foreignKeys: [],
    });
    expect(asked()[1]).toEqual([
      "GetTableMetadata",
      { CatalogName: "AwsDataCatalog", DatabaseName: "shop", TableName: "people", WorkGroup: "team" },
    ]);
  });

  test("all of a kind are described by the listing alone, and what is left out is said", async () => {
    const { scope, requests } = on({ ListTableMetadata: paged("TableMetadataList", TABLES, 2) });
    const all = await describeAll(scope, SHOP, "table");
    expect(all.details.map(({ path }) => path[2])).toEqual(["B", "a.b", "people"]);
    expect(all.details[2]?.columns).toHaveLength(4);
    expect(all).not.toHaveProperty("truncated");
    expect(requests.map(({ operation }) => operation)).toEqual([
      "ListDataCatalogs",
      "ListTableMetadata",
      "ListTableMetadata",
    ]);
    expect(await describeAll(scope, SHOP, "table", 1)).toMatchObject({
      details: [{ path: [...SHOP, "people"] }],
      truncated: { limit: 1, reason: "The first 1 that Athena listed are described." },
    });
    // Three are all there are, so nothing was left out.
    expect(await describeAll(scope, SHOP, "table", 3)).not.toHaveProperty("truncated");
  });
});

describe("a listing ends", () => {
  const endless = (member: string, item: (at: number) => JsonObject, size = 50) => {
    let nth = 0;
    return () => {
      nth += 1;
      return { [member]: Array.from({ length: size }, (_, at) => item(nth * 100 + at)), NextToken: `t${nth}` };
    };
  };

  test("where it holds more than the tree shows", async () => {
    const tables = endless("TableMetadataList", (at) => ({ Name: `t${at}` }));
    await expect(listObjects(on({ ListTableMetadata: tables }).scope, SHOP, "table")).rejects.toMatchObject({
      kind: "query",
      message:
        "This database holds more than 10,000 tables, the most the tree lists. Query information_schema.tables in the editor, which AWS bills.",
    });
    expect((await describeAll(on({ ListTableMetadata: tables }).scope, SHOP, "table")).truncated?.limit).toBe(10_000);
    const databases = endless("DatabaseList", (at) => ({ Name: `d${at}` }));
    await expect(listContainers(on({ ListDatabases: databases }).scope, ["AwsDataCatalog"])).rejects.toThrow(
      "more than 5,000 databases",
    );
    const sources = endless("DataCatalogsSummary", (at) => ({ CatalogName: `c${at}`, Type: "GLUE" }));
    await expect(listContainers(on({ ListDataCatalogs: sources }).scope)).rejects.toThrow(
      "more than 1,000 data sources",
    );
  });

  test("where its descriptions pass 32 MiB, and says how many it holds", async () => {
    const Comment = "c".repeat(8 * 1_048_576);
    const wide = endless("TableMetadataList", (at) => ({ Name: `t${at}`, Columns: [{ Name: "a", Comment }] }), 1);
    const { details, truncated } = await describeAll(on({ ListTableMetadata: wide }).scope, SHOP, "table");
    expect([details.length, truncated?.limit]).toEqual([3, 3]);
  });

  test("where its pages hold nothing and go on, or are the same page again", async () => {
    const empty = endless("TableMetadataList", () => ({}), 0);
    await expect(listObjects(on({ ListTableMetadata: empty }).scope, SHOP, "table")).rejects.toMatchObject({
      kind: "query",
    });
    expect((await describeAll(on({ ListTableMetadata: empty }).scope, SHOP, "table")).truncated).toBeDefined();
    const again = { TableMetadataList: [{ Name: "t" }], NextToken: "same" };
    const { scope, requests } = on({ ListTableMetadata: again });
    await expect(listObjects(scope, SHOP, "table")).rejects.toMatchObject({ kind: "connection" });
    expect(requests).toHaveLength(3);
  });
});

test("a path of another form asks for nothing", async () => {
  const { scope, requests } = on({});
  const calls = [
    () => listContainers(scope, ["a", "b"]),
    () => listObjects(scope, ["a"], "table"),
    () => countObjects(scope, []),
    () => describeAll(scope, ["a", "b", "c"], "table"),
    () => describeOne(scope, ["a", "b"]),
  ];
  for (const call of calls) {
    // oxlint-disable-next-line no-await-in-loop -- one call at a time, so a failure names it.
    await expect((async () => call())()).rejects.toMatchObject({ kind: "refused-before-send" });
  }
  expect(requests).toEqual([]);
});

test.each<[string, JsonObject]>([
  ["a list that is none", { TableMetadataList: {} }],
  ["an entry that is none", { TableMetadataList: [1] }],
  ["an entry without a name", { TableMetadataList: [{}] }],
  ["a token that is no text", { TableMetadataList: [], NextToken: 1 }],
])("an answer with %s is not Athena's", async (_what, answer) => {
  await expect(listObjects(on({ ListTableMetadata: answer }).scope, SHOP, "table")).rejects.toMatchObject({
    kind: "connection",
  });
});

test("a description of another form is not Athena's", async () => {
  for (const answer of [{}, { TableMetadata: [] }, { TableMetadata: { Name: "t", Columns: [1] } }]) {
    // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a failure names it.
    await expect(describeOne(on({ GetTableMetadata: answer }).scope, [...SHOP, "t"])).rejects.toMatchObject({
      kind: "connection",
    });
  }
});
