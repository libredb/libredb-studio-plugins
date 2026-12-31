/** Health and the panels over what each version was captured to answer, and over figures a server does not give. */
import { expect, test } from "bun:test";
import { GreptimedbError } from "../../src/errors";
import { readHealth, readOverview, readTables } from "../../src/monitoring";
import { replay, VERSIONS } from "../helpers/captures";
import { records, scripted } from "../helpers/fake-server";

const refused = new GreptimedbError("query", "No such table.", { status: 400 });
const NODES = [
  "peer_type String",
  "start_time TimestampMillisecond",
  "uptime String",
  "total_memory_bytes Int64",
  "memory_usage_bytes Int64",
  "cpu_usage_millicores Int64",
  "total_cpu_millicores Int64",
];

test("health is one read, with the version the open found", async () => {
  const { send, asked } = scripted(() => ({ body: records(["Int64(1) Int64"], [[1]]) }));
  expect(await readHealth(send, "1.3.3")).toMatchObject({ description: "GreptimeDB 1.3.3", databaseSize: "N/A" });
  expect(asked).toEqual(["SELECT 1"]);
  await expect(readHealth(scripted(() => refused).send, "1.3.3")).rejects.toThrow("No such table.");
});

test.each(VERSIONS)("the overview and the tables of GreptimeDB %s", async (version) => {
  const overview = await readOverview(replay(version), version);
  expect(overview).toMatchObject({ version, tableCount: 12, maxConnections: 0, indexCount: 0 });
  expect(overview.startTime?.getTime()).toBeGreaterThan(Date.UTC(2026, 0));
  expect(overview.uptime).toMatch(/^\d+m?s/);
  expect(overview.databaseSizeBytes).toBeGreaterThan(1_000_000);
  const metrics = Object.fromEntries((overview.metrics ?? []).map(({ id, value }) => [id, value]));
  expect(metrics).toMatchObject({ views: 3, flows: 1, regions: 12, "memory-total": 2_147_483_648 });
  expect(metrics.memory).toBeGreaterThan(1_000_000);
  // A server alone is no cluster.
  expect(metrics).not.toHaveProperty("nodes");
  const tables = await readTables(replay(version));
  expect(tables).toHaveLength(11);
  expect(tables[0]).toMatchObject({ schemaName: "public", tableName: "big", rowCount: 1_000_000 });
  const sizes = tables.map(({ totalSizeBytes }) => totalSizeBytes ?? 0);
  expect(sizes).toEqual(sizes.toSorted((one, other) => other - one));
  expect(tables.find(({ tableName }) => tableName === "cpu")).toMatchObject({ rowCount: 2, indexSizeBytes: 1_034 });
  for (const { tableSizeBytes = Number.NaN, indexSizeBytes = Number.NaN, totalSizeBytes } of tables) {
    expect(tableSizeBytes + indexSizeBytes).toBe(totalSizeBytes);
  }
});

test("the nodes of a cluster are added up, without those that say nothing", async () => {
  const { send } = scripted((sql) =>
    sql.includes("cluster_info")
      ? {
          body: records(NODES, [
            ["DATANODE", 1_000, "9days", 8_000, 1_000, 10, 4_000],
            ["METASRV", 0, "", -1, -1, -1, -1],
            ["FRONTEND", 3_000_000, "1h", null, 500, 5, null],
            ["FRONTEND", 2_000_000, "2h", 100, 1, 1, 1],
            ["FRONTEND", 0, "never", 0, 0, 0, 0],
          ]),
        }
      : refused,
  );
  const overview = await readOverview(send, "1.3.3");
  expect(overview.startTime).toEqual(new Date(2_000_000));
  expect(overview.uptime).toBe("2h");
  expect((overview.metrics ?? []).map(({ id, value }) => [id, value])).toEqual([
    ["memory", 1_501],
    ["memory-total", 8_100],
    ["cpu", 16],
    ["nodes", 5],
  ]);
  // The server refused these, so nothing is said of them.
  expect(overview).toMatchObject({ databaseSize: "N/A", tableCount: 0 });
  expect(overview).not.toHaveProperty("databaseSizeBytes");
});

test("a server that states nothing of itself leaves an overview of what is known, a lost one does not", async () => {
  expect(await readOverview(scripted(() => refused).send, "1.3.3")).toEqual({
    version: "1.3.3",
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: 0,
    tableCountSampledFrom: "no table, since the server refused the count",
    indexCount: 0,
    metrics: [],
  });
  const lost = new GreptimedbError("connection", "Gone.");
  await expect(readOverview(scripted(() => lost).send, "1.3.3")).rejects.toBe(lost);
});

test("figures of a table that are not numbers are left out", async () => {
  const columns = [
    "table_schema String",
    "table_name String",
    "row_total UInt64",
    "bytes UInt64",
    "index_bytes UInt64",
  ];
  const { send } = scripted(() => ({ body: records(columns, [["a", "t", null, null, null]]) }));
  expect(await readTables(send)).toEqual([{ schemaName: "a", tableName: "t", totalSize: "N/A", totalSizeBytes: 0 }]);
});
