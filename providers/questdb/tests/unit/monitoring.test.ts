/** Health and the panels over what each version was captured to answer, and over figures a server does not give. */
import { expect, test } from "bun:test";
import type { Send } from "../../src/client";
import { QuestdbError } from "../../src/errors";
import { readHealth, readOverview, readSessions, readTables } from "../../src/monitoring";
import { captured, scripted, VERSIONS } from "../helpers/captures";

const replay =
  (version: string): Send =>
  async ({ sql = "" }) => ({ body: JSON.parse(captured(version, sql).text), bytes: 1 });
const refusing: Send = () => Promise.reject(new QuestdbError("query", "unknown function", { status: 400 }));

test("health is one read, with the version the open found", async () => {
  const { send, asked } = scripted(() => ({ columns: ["1"], rows: [[1]] }));
  expect(await readHealth(send, "10.4.0")).toMatchObject({ description: "QuestDB 10.4.0", databaseSize: "N/A" });
  expect(asked).toEqual(["SELECT 1"]);
  await expect(readHealth(refusing, "10.4.0")).rejects.toThrow("unknown function");
});

test.each(VERSIONS)("the overview and the tables of QuestDB %s", async (version) => {
  const overview = await readOverview(replay(version), version);
  expect(overview).toMatchObject({ version, tableCount: 7, maxConnections: 0, indexCount: 0 });
  expect(overview.startTime).toBeInstanceOf(Date);
  expect(overview.uptime).toMatch(/^[\d.]+(?:ms|s|m)$/);
  expect(overview.databaseSizeBytes).toBeGreaterThan(0);
  const metrics = Object.fromEntries((overview.metrics ?? []).map(({ id, value }) => [id, value]));
  expect(metrics).toMatchObject({ tables: 7, views: 2, "materialized-views": 1, suspended: 0 });
  expect(metrics["live-views"]).toBe(version === "10.4.0" ? 1 : 0);
  expect(metrics.memory).toBeGreaterThan(0);
  const tables = await readTables(replay(version));
  expect(tables.map(({ tableName }) => tableName)).not.toContain("btc");
  expect(tables.find(({ tableName }) => tableName === "trades")).toMatchObject({ schemaName: "", rowCount: 10_000 });
});

test("figures a server refuses are left out, and a suspended table is a warning", async () => {
  expect(await readOverview(refusing, "8.2.0")).toEqual({
    ...{ version: "8.2.0", uptime: "N/A", maxConnections: 0, databaseSize: "N/A", tableCount: 0, indexCount: 0 },
    metrics: [],
  });
  const lost = new QuestdbError("connection", "Gone.");
  await expect(readOverview(() => Promise.reject(lost), "8.2.0")).rejects.toBe(lost);
  const { send } = scripted((sql) => ({
    columns: ["n", "seconds", "started"],
    rows: sql.includes("table_suspended") ? [["2", null, null]] : [[null, "7300", "no time"]],
  }));
  const { metrics, uptime, startTime } = await readOverview(send, "10.4.0");
  expect(metrics).toContainEqual({ id: "suspended", label: "Suspended tables", value: 2, status: "warning" });
  expect([uptime, startTime]).toEqual(["2.03h", undefined]);
});

test("a table without figures is listed without them", async () => {
  const { send } = scripted(() => ({ columns: ["tableName", "rowCount", "diskSize"], rows: [["a", null, null]] }));
  expect(await readTables(send)).toEqual([{ schemaName: "", tableName: "a", totalSize: "N/A", totalSizeBytes: 0 }]);
});

test("the statements that run are shown without the mark of a run and without the one that asks", async () => {
  let asked = "";
  const send: Send = async (request) => {
    asked = request.sql ?? "";
    const row = (id: string, ms: unknown, query: unknown) => [
      id,
      "admin",
      "2026-12-20T00:00:00.123456Z",
      ms,
      "active",
      query,
    ];
    return scripted(() => ({
      columns: ["query_id", "username", "query_start", "ms", "state", "query"],
      rows: [
        row("5", "90500", "/* libredb-0123456789abcdef */ select 1"),
        row("6", 1, asked),
        ["9007199254740993", null, null, -4, null, "x".repeat(20_000)],
        row("8", 12, "select 8"),
      ],
    })).send(request);
  };
  const sessions = await readSessions(send, 2);
  expect(asked).toEndWith("LIMIT 3");
  expect(sessions).toHaveLength(2);
  expect(sessions[0]).toEqual({
    ...{ pid: "5", user: "admin", database: "qdb", state: "active", activity: "active", query: "select 1" },
    ...{ queryStart: new Date("2026-12-20T00:00:00.123Z"), duration: "1.51m", durationMs: 90_500, terminable: false },
  });
  expect(sessions[1]).toMatchObject({ pid: "9007199254740993", user: "", durationMs: 0, duration: "0ms" });
  expect(sessions[1]?.query).toHaveLength(10_000);
});
