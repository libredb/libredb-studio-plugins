/** Health and the panels over what each version was captured to answer, and over figures a server does not give. */
import { expect, test } from "bun:test";
import type { Send } from "../../src/client";
import { TimeplusError } from "../../src/errors";
import { readHealth, readOverview, readSessions, readSlowQueries, readStorage, readTables } from "../../src/monitoring";
import { captured, scripted, VERSIONS } from "../helpers/captures";
import { PASSWORD } from "../helpers/credentials";

const replay =
  (version: string): Send =>
  async ({ sql }) => ({ body: JSON.parse(captured(version, sql).text), bytes: 1 });
const refusing: Send = () => Promise.reject(new TimeplusError("permission", "This user may not.", { code: 497 }));

test("health is one read, with the version the open found", async () => {
  const { send, asked } = scripted(() => ({ columns: ["seconds"], rows: [["7300"]] }));
  expect(await readHealth(send, "3.0.33")).toMatchObject({
    ...{ description: "Timeplus Proton 3.0.33", databaseSize: "N/A", uptime: "2.03h" },
    ...{ slowQueries: [], activeSessions: [] },
  });
  expect(asked).toEqual(["SELECT uptime() AS seconds"]);
  await expect(readHealth(refusing, "3.0.33")).rejects.toThrow("This user may not.");
});

test.each(VERSIONS)("the overview, the tables and the disks of Proton %s", async (version) => {
  const overview = await readOverview(replay(version), version);
  expect(overview).toMatchObject({ version, tableCount: 10, maxConnections: 4096, indexCount: 0 });
  expect(overview.uptime).toMatch(/^[\d.]+(?:ms|s|m)$/);
  expect(overview.databaseSizeBytes).toBeGreaterThan(40_000_000);
  const metrics = Object.fromEntries((overview.metrics ?? []).map(({ id, value }) => [id, value]));
  expect(metrics).toMatchObject({ streams: 10, "materialized-views": 2, "external-streams": 2, "failed-views": 0 });
  expect(metrics["running-views"]).toBe(2);
  expect(metrics.memory).toBeGreaterThan(0);
  const tables = await readTables(replay(version), undefined);
  expect(tables[0]).toMatchObject({ schemaName: "default", tableName: "big", rowCount: 5_000_000 });
  expect(tables.find(({ tableName }) => tableName === "emp")).toMatchObject({ rowCount: 8 });
  expect(new Set(tables.map(({ schemaName }) => schemaName))).toEqual(new Set(["default", "shop"]));
  const [disk] = await readStorage(replay(version));
  expect(disk).toMatchObject({ name: "default" });
  expect(disk?.usagePercent).toBeWithin(0, 100.1);
});

test("figures a server refuses are left out, and a failed view is a warning", async () => {
  expect(await readOverview(refusing, "3.0.33")).toEqual({
    ...{ version: "3.0.33", uptime: "N/A", maxConnections: 0, databaseSize: "N/A", tableCount: 0, indexCount: 0 },
    metrics: [],
  });
  const lost: Send = () => Promise.reject(new TimeplusError("connection", "Gone."));
  await expect(readOverview(lost, "3.0.33")).rejects.toThrow("Gone.");
  const { send } = scripted((sql) => ({ columns: ["n"], rows: [[sql.includes("v_failed_mat_views") ? "2" : null]] }));
  expect((await readOverview(send, "3.0.33")).metrics).toEqual([
    { id: "failed-views", label: "Failed materialized views", value: 2, status: "warning" },
  ]);
});

test("the tables of one database are asked for by its name", async () => {
  const { send, asked } = scripted(() => ({
    columns: ["database", "table", "row_count", "bytes"],
    rows: [["s'p", "a", null, null]],
  }));
  expect(await readTables(send, "s'p")).toEqual([
    {
      ...{ schemaName: "s'p", tableName: "a", tableSizeBytes: 0, tableSize: "0 B" },
      ...{ totalSize: "0 B", totalSizeBytes: 0 },
    },
  ]);
  expect(asked[0]).toContain("WHERE database = 's\\'p' GROUP BY");
});

const COLUMNS = ["query_id", "user", "elapsed", "query", "current_database", "address"];

test("the statements that run are shown without a password, and of a definition only its first words", async () => {
  const { send, asked } = scripted(() => ({
    columns: COLUMNS,
    rows: [
      ["a", "studio", 1.5, `SELECT '${PASSWORD}', * FROM url('http://u:p4ss@h/x')`, "default", "::1"],
      ["b", "studio", 0, "CREATE EXTERNAL STREAM kafka1 (raw string) SETTINGS password = 'other'", "default", "::1"],
      ["c", "studio", 0, "CREATE USER 'other' IDENTIFIED BY 'other'", "default", "::1"],
      [".mv-1", "", 60, "SELECT count() FROM devices", "default", ""],
      ["d", "studio", 0, `SELECT '${"x".repeat(5_000)}'`, "default", "::1"],
    ],
  }));
  const found = await readSessions(send, 50, [PASSWORD]);
  expect(asked[0]).toEndWith("ORDER BY elapsed DESC LIMIT 50");
  const text = JSON.stringify(found);
  for (const secret of [PASSWORD, "p4ss", "other"]) expect(text).not.toContain(secret);
  expect(found.map(({ query }) => query.length <= 2_000)).toEqual([true, true, true, true, true]);
  expect(found[0]).toMatchObject({ pid: "a", user: "studio", state: "running", durationMs: 1_500, terminable: false });
  expect(found[1]?.query).toBe("CREATE EXTERNAL STREAM ...");
  expect(found[2]?.query).toBe("CREATE USER ...");
  expect(found[3]).toMatchObject({ user: "materialized view", duration: "1.00m" });
  await readSessions(send, 9_999, []);
  expect(asked[1]).toEndWith("LIMIT 200");
});

test("the slowest reads are asked for up to a bound, and none are there before the server keeps a list", async () => {
  const { send, asked } = scripted(() => ({
    columns: ["query_id", "query_duration_ms", "result_rows", "query"],
    rows: [["a", "15", "2", "SELECT 1"]],
  }));
  expect(await readSlowQueries(send, 9_999, [])).toEqual([
    { queryId: "a", query: "SELECT 1", calls: 1, totalTime: 15, avgTime: 15, rows: 2 },
  ]);
  expect(asked[0]).toEndWith("LIMIT 50");
  const missing: Send = () => Promise.reject(new TimeplusError("query", "It is not there.", { code: 60 }));
  expect(await readSlowQueries(missing, 10, [])).toEqual([]);
  await expect(readSlowQueries(refusing, 10, [])).rejects.toThrow("This user may not.");
});

test("a disk without a size has no share of one", async () => {
  const { send } = scripted(() => ({
    columns: ["name", "path", "free_space", "total_space"],
    rows: [["s3", "/", null, "0"]],
  }));
  expect(await readStorage(send)).toEqual([{ name: "s3", location: "/", size: "0 B", sizeBytes: 0 }]);
});
