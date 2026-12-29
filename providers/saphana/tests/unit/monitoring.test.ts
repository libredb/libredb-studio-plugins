/** Health and the panels: what a user of few rights is not told is absent, never zero. */
import { afterEach, describe, expect, test } from "bun:test";
import type { MonitoringPanelAnswer, MonitoringPanelRequest } from "@libredb/provider-sdk/calls";
import { type HanaServer, startHanaServer } from "../helpers/hana-server";
import { type Opened, opened } from "../helpers/served";
import { table } from "../helpers/wire";

let server: HanaServer;
let on: Opened;
afterEach(async () => {
  await on.close();
  await server.stop();
});

type Rows = readonly (readonly (string | number | null)[])[];

const BASE: Readonly<Record<string, Rows>> = {
  "SELECT 1 FROM DUMMY": [[1]],
  M_DATABASE: [["HXE", "2.00.089.06.1", 93_784]],
  "SYS.INDEXES": [[12, 34]],
};

async function serving(answers: Readonly<Record<string, Rows>>): Promise<void> {
  server = await startHanaServer({
    answer({ text }) {
      const rows = Object.entries({ ...answers, ...BASE }).find(([part]) => text.includes(part))?.[1] ?? [];
      return table(rows);
    },
  });
  on = await opened(server.port);
}

/** The answer of the one panel that is asked for. */
const panel = async <P extends MonitoringPanelRequest>(request: P) =>
  (await on.panel(request)) as Extract<MonitoringPanelAnswer, Record<P["panel"], unknown>>;

const RIGHTS = { M_DISK_USAGE: [[5_368_709_120]], EFFECTIVE_PRIVILEGES: [["CATALOG READ"]], M_CONNECTIONS: [[7]] };

describe("health and the overview", () => {
  test("state the size and the connections where the user may read them", async () => {
    await serving(RIGHTS);
    expect(await on.health()).toMatchObject({
      activeConnections: 7,
      uptime: "1d 2h 3m",
      description: "SAP HANA 2.00.089.06.1, database HXE",
    });
    const { overview } = await panel({ panel: "overview" });
    expect(overview).toMatchObject({
      databaseSizeBytes: 5_368_709_120,
      activeConnections: 7,
      tableCount: 12,
      indexCount: 34,
    });
  });

  test.each([
    ["no row", []],
    ["-1", [[-1]]],
  ])("leave out what the user may not read, which the server says by %s", async (_name, size) => {
    await serving({ M_DISK_USAGE: size, M_CONNECTIONS: [[1]] });
    const { overview } = await panel({ panel: "overview" });
    expect([overview?.databaseSizeBytes, overview?.activeConnections]).toEqual([undefined, undefined]);
    expect(await on.health()).toMatchObject({ databaseSize: "N/A" });
    expect(server.statements().some((each) => each.includes("COUNT(*) FROM SYS.M_CONNECTIONS"))).toBe(false);
  });
});

test("sessions are listed once each, with the statement each runs", async () => {
  const session = (id: number, status: string, seconds: number | null, statement: string | null) => [
    ...[id, "ALICE", "LibreDB Studio", "10.0.0.1", status, seconds, statement],
  ];
  await serving({
    M_ACTIVE_STATEMENTS: [
      session(5, "RUNNING", 3, "SELECT 1"),
      session(5, "RUNNING", 9, "SELECT 2"),
      session(6, "IDLE", null, null),
      session(7, "QUEUING", 0, ""),
    ],
  });
  const { activeSessions } = await panel({ panel: "activeSessions", limit: 10_000 });
  expect(activeSessions?.map(({ pid, activity, query, durationMs }) => [pid, activity, query, durationMs])).toEqual([
    [5, "active", "SELECT 1", 3_000],
    [6, "idle", "", 0],
    [7, "other", "", 0],
  ]);
  expect(server.statements().at(-1)).toStartWith("SELECT TOP 1000 ");
});

test("slow statements come with their times in milliseconds, and the password in none", async () => {
  await serving({ M_SQL_PLAN_CACHE: [["h", "SELECT 'pass-of-alice'", 2, 3_000, 1_500, 1_000, 2_000, 9]] });
  const { slowQueries } = await panel({ panel: "slowQueries", limit: 10 });
  expect(slowQueries).toMatchObject([{ queryId: "h", calls: 2, totalTime: 3, avgTime: 1.5, rows: 9 }]);
  expect(JSON.stringify(slowQueries)).not.toContain("pass-of-alice");
});

test("tables are those of the schema asked for, else all but the server's own", async () => {
  await serving({
    M_TABLES: [
      ["S", "T", 5, 2_048],
      ["S", "U", null, null],
    ],
  });
  const { tables } = await panel({ panel: "tables", schema: "it's" });
  expect(tables).toEqual([
    { schemaName: "S", tableName: "T", rowCount: 5, totalSize: "2 KB", totalSizeBytes: 2_048 },
    { schemaName: "S", tableName: "U", totalSize: "N/A", totalSizeBytes: 0 },
  ]);
  expect(server.statements().at(-1)).toContain("SCHEMA_NAME = 'it''s'");
  await on.panel({ panel: "tables" });
  expect(server.statements().at(-1)).toContain("SCHEMA_NAME <> 'SYS'");
});
