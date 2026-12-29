/** The panels: what each query's rows become, and what is told where the server refuses one. */
import { afterEach, describe, expect, test } from "bun:test";
import type { MonitoringPanelRequest } from "@libredb/provider-sdk/calls";
import { fakeRedshift, type FakeServer, type Reply, VERSION } from "../helpers/fake-redshift";
import { failure } from "../helpers/messages";
import { opened, type Opened, refusalOf } from "../helpers/served";

let server: FakeServer;
let on: Opened;

afterEach(async () => {
  await on.close();
  await server.stop();
});

/** A server that answers a query by a part of its text, the first entry that fits. */
async function serving(
  answers: Readonly<Record<string, Reply | readonly (readonly (string | null)[])[]>>,
): Promise<void> {
  server = await fakeRedshift({
    answer(sql) {
      const found = Object.entries(answers).find(([part]) => sql.includes(part))?.[1] ?? [];
      if (!Array.isArray(found)) return found as Reply;
      return { columns: (found[0] ?? ["x"]).map((_: unknown, index: number) => [`c${index}`]), rows: found };
    },
  });
  on = await opened(server.port);
}

/** The part `name` of a panel's answer. */
async function read(request: MonitoringPanelRequest, name: string): Promise<unknown> {
  return Object.entries(await on.panel(request)).find(([part]) => part === name)?.[1];
}

const DENIED: Reply = { error: failure("42501", "permission denied for relation svv_table_info") };

describe("the overview", () => {
  const ANSWERS = {
    "version()": [[VERSION]],
    svv_redshift_tables: [["7"]],
    sys_session_history: [["3"]],
    sys_query_history: [
      ["running   ", "2"],
      ["planning", "1"],
      ["queued", "4"],
    ],
  };

  test("counts what the server counts, and leaves the rest open", async () => {
    await serving(ANSWERS);
    const overview = await read({ panel: "overview" }, "overview");
    expect(overview).toEqual({
      version: VERSION,
      uptime: "N/A",
      activeConnections: 3,
      maxConnections: 0,
      databaseSize: "N/A",
      tableCount: 7,
      indexCount: 0,
      metrics: [
        { id: "running", label: "Running statements", value: 3, unit: "count" },
        { id: "queued", label: "Queued statements", value: 4, unit: "count" },
      ],
    });
  });

  test("stands without the count of connections where that is refused", async () => {
    await serving({ ...ANSWERS, sys_session_history: DENIED });
    const overview = await read({ panel: "overview" }, "overview");
    expect(overview).not.toHaveProperty("activeConnections");
    expect(overview).toMatchObject({ tableCount: 7 });
  });
});

test("the sessions show each one once, its latest query first, their texts without what pads them", async () => {
  await serving({
    sys_session_history: [
      ["1073807506", "dev   ", "alice", "SELECT 1   ", "running   ", "61000"],
      ["1073807506", "dev", "alice", "SELECT 0", "running", "99000"],
      ["1073807507", "dev", "bob", "COPY t", "queued", "10"],
      ["1073807508", "dev", null, null, null, null],
    ],
  });
  const activeSessions = await read({ panel: "activeSessions", limit: 1_000 }, "activeSessions");
  const session = { database: "dev", terminable: false };
  expect(activeSessions).toEqual([
    {
      ...session,
      pid: "1073807506",
      user: "alice",
      state: "running",
      activity: "active",
      query: "SELECT 1",
      duration: "61s",
      durationMs: 61_000,
    },
    {
      ...session,
      pid: "1073807507",
      user: "bob",
      state: "queued",
      activity: "waiting",
      query: "COPY t",
      duration: "0s",
      durationMs: 10,
    },
    {
      ...session,
      pid: "1073807508",
      user: "",
      state: "idle",
      activity: "idle",
      query: "",
      duration: "0s",
      durationMs: 0,
    },
  ]);
  expect(server.statements().at(-1)).toContain("LIMIT 200");
});

test("the slow queries are in milliseconds, and an odd number fails nothing", async () => {
  await serving({
    generic_query_hash: [
      ["SELECT 1", "3", "4.5", "1.5", "1.0", "2.5", "30", "oPuFtjEPLTs=   "],
      ["SELECT 2", "1", "?", "2", null, null, null, null],
    ],
  });
  const slowQueries = await read({ panel: "slowQueries", limit: 5 }, "slowQueries");
  expect(slowQueries).toEqual([
    {
      queryId: "oPuFtjEPLTs=",
      query: "SELECT 1",
      calls: 3,
      totalTime: 4.5,
      avgTime: 1.5,
      minTime: 1,
      maxTime: 2.5,
      rows: 30,
    },
    { query: "SELECT 2", calls: 1, totalTime: 0, avgTime: 2, rows: 0 },
  ]);
  expect(server.statements().at(-1)).toContain("LIMIT 5");
});

describe("the tables", () => {
  test("have their size in bytes and their rows", async () => {
    await serving({
      svv_table_info: [
        ["public", "sales", "2", "172456", "1.5"],
        ["public", "odd", null, null, null],
      ],
    });
    const tables = await read({ panel: "tables", schema: "public" }, "tables");
    expect(tables).toEqual([
      {
        schemaName: "public",
        tableName: "sales",
        rowCount: 172_456,
        totalSize: "2 MB",
        totalSizeBytes: 2_097_152,
        bloatRatio: 1.5,
      },
      { schemaName: "public", tableName: "odd", totalSize: "N/A", totalSizeBytes: 0 },
    ]);
    expect(server.sent.at(-1)?.values).toEqual(["public"]);
  });

  test("tell who may read them where the server refuses", async () => {
    await serving({ svv_table_info: DENIED });
    const refusal = await refusalOf(on.panel({ panel: "tables" }));
    expect(refusal).toMatchObject({
      kind: "permission",
      message: "Only a superuser reads SVV_TABLE_INFO. Ask for GRANT SELECT ON svv_table_info TO <user>.",
    });
  });
});
