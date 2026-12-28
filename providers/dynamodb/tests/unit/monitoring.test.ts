/** Health and the panels: that a figure nobody stated is left out and never 0. */
import { describe, expect, test } from "bun:test";
import { readHealth, readOverview, readTables } from "../../src/monitoring";
import { refused, scripted } from "../helpers/scripted";

const denied = refused("AccessDeniedException", "ListTables");

test("health is one small request, and says whether the key may list", async () => {
  const { send, requests } = scripted({ ListTables: { TableNames: ["secret-table"] } });
  const health = await readHealth(send);
  expect(health).toMatchObject({ databaseSize: "N/A", description: "Tables can be listed" });
  expect(health.roundTripMs).toBeGreaterThanOrEqual(0);
  expect(JSON.stringify(health)).not.toContain("secret-table");
  expect(requests).toEqual([{ operation: "ListTables", body: { Limit: 1 } }]);
  expect((await readHealth(scripted({ ListTables: denied }).send)).description).toBe("This key may not list tables");
  await expect(readHealth(scripted({ ListTables: refused("ThrottlingException") }).send)).rejects.toThrow("throttled");
});

describe("the overview", () => {
  const limits = {
    AccountMaxReadCapacityUnits: 80_000,
    AccountMaxWriteCapacityUnits: 80_000,
    TableMaxReadCapacityUnits: 40_000,
    TableMaxWriteCapacityUnits: 40_000,
  };

  test("is the tables and the account's limits", async () => {
    const { send } = scripted({ ListTables: { TableNames: ["a", "b"] }, DescribeLimits: limits });
    expect(await readOverview(send)).toMatchObject({
      tableCount: 2,
      metrics: [
        { id: "tables", label: "Tables", value: 2 },
        { id: "account-read-capacity", label: "Account read capacity limit", value: 80_000 },
        { id: "account-write-capacity", label: "Account write capacity limit", value: 80_000 },
        { id: "table-read-capacity", label: "Table read capacity limit", value: 40_000 },
        { id: "table-write-capacity", label: "Table write capacity limit", value: 40_000 },
      ],
    });
  });

  test("leaves out what the server does not know and what the key may not ask for", async () => {
    const alternator = scripted({ ListTables: { TableNames: ["a"] } });
    expect((await readOverview(alternator.send)).metrics).toEqual([{ id: "tables", label: "Tables", value: 1 }]);
    const narrow = scripted({ ListTables: denied, DescribeLimits: denied });
    expect((await readOverview(narrow.send)).metrics).toEqual([]);
    const failing = scripted({ ListTables: {}, DescribeLimits: limits });
    await expect(readOverview(failing.send)).rejects.toMatchObject({ kind: "connection" });
  });
});

describe("the tables", () => {
  test("have the counts and sizes the server states, the indexes' summed", async () => {
    const { send } = scripted({
      ListTables: { TableNames: ["b", "a"] },
      DescribeTable: ({ TableName }) =>
        TableName === "a"
          ? {
              Table: {
                ItemCount: 40,
                TableSizeBytes: 2_048,
                GlobalSecondaryIndexes: [{ IndexSizeBytes: 512 }, {}],
                LocalSecondaryIndexes: [{ IndexSizeBytes: 512 }],
              },
            }
          : { Table: {} },
    });
    expect(await readTables(send)).toEqual([
      {
        schemaName: "",
        tableName: "a",
        rowCount: 40,
        tableSizeBytes: 2_048,
        tableSize: "2 KB",
        indexSizeBytes: 1_024,
        indexSize: "1 KB",
        totalSizeBytes: 3_072,
        totalSize: "3 KB",
      },
      { schemaName: "", tableName: "b", totalSize: "N/A", totalSizeBytes: 0 },
    ]);
  });

  test("are those the key may describe and that are still there, and refused only where it may describe none", async () => {
    const describing = refused("AccessDeniedException", "DescribeTable", "not yours");
    const some = scripted({
      ListTables: { TableNames: ["theirs", "mine", "gone"] },
      DescribeTable: ({ TableName }) =>
        TableName === "mine"
          ? { Table: { ItemCount: 1 } }
          : TableName === "gone"
            ? refused("ResourceNotFoundException", "DescribeTable")
            : describing,
    });
    expect((await readTables(some.send)).map(({ tableName }) => tableName)).toEqual(["mine"]);
    const none = scripted({ ListTables: { TableNames: ["a", "b"] }, DescribeTable: describing });
    await expect(readTables(none.send)).rejects.toMatchObject({ kind: "permission" });
  });

  test("are the first 100 by name", async () => {
    const names = Array.from({ length: 101 }, (_, at) => `t${String(at).padStart(3, "0")}`).reverse();
    const { send, requests } = scripted({ ListTables: { TableNames: names }, DescribeTable: { Table: {} } });
    const tables = await readTables(send);
    expect(tables).toHaveLength(100);
    expect(tables.at(-1)?.tableName).toBe("t099");
    expect(requests).toHaveLength(101);
  });
});
