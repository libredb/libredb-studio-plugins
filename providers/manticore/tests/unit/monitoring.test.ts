/** Health and the panels over what three versions answered, and that a figure nobody knows is not shown as 0. */
import { describe, expect, test } from "bun:test";
import { readHealth, readOverview, readSessions, readTables } from "../../src/monitoring";
import { capturedAnswers, replay, scripted, VERSIONS } from "../helpers/captures";
import { DENIED, errorAnswer, table } from "../helpers/fake-server";
import { refusal } from "../helpers/runs";

const TABLES = table(
  ["Table", "Type"],
  [
    ["a", "rt"],
    ["b", "local"],
    ["c", "distributed"],
  ],
);
const THREADS = [
  ...[
    "TID:long",
    "Name",
    "Proto",
    "State",
    "Connection from",
    "ConnID:long long",
    "This/prev job time",
    "Jobs done:long",
  ],
  ...["Thread status", "Info"],
];
const thread = (id: number, time: string, info: string) => [
  1,
  "work_1",
  "http",
  "query",
  "10.0.0.1:5",
  id,
  time,
  3,
  "working",
  info,
];

describe.each(VERSIONS)("%s", (version) => {
  const { send } = replay(version);

  test("health is its version", async () => {
    expect(await readHealth(send)).toMatchObject({
      description: `Manticore ${version}`,
      activeSessions: [],
      slowQueries: [],
    });
  });

  test("the overview counts the tables and tells how long it has been up", async () => {
    const overview = await readOverview(send, version);
    const plain = version.startsWith("27.") ? 6 : 7;
    expect(overview).toMatchObject({ version, tableCount: plain + 2, databaseSize: "N/A" });
    expect(overview.uptime).toMatch(/^\d+(?:\.\d+)?(?:ms|s|m)$/);
    expect(overview.startTime?.getTime()).toBeGreaterThan(Date.now() - 3_600_000);
    const of = Object.fromEntries((overview.metrics ?? []).map(({ id, value }) => [id, value]));
    expect(of).toMatchObject({ tables: plain, distributed: 1, percolate: 1 });
    // Not the server's work_queue_length, which is above ten where nothing waits.
    expect(Object.keys(of)).toEqual([
      "tables",
      "distributed",
      "percolate",
      "queries",
      "workers-total",
      "workers-active",
    ]);
  });

  test("the session that asks is none", async () => {
    expect(await readSessions(send, 50)).toEqual([]);
  });

  test("each table has its rows and its size, and a distributed one has none", async () => {
    // The capture has the figures of the tables that differ; the others are as `types` is.
    const answers = capturedAnswers(version);
    const every = scripted((sql) => (answers[sql] ?? answers["SHOW TABLE `types` STATUS"]) as object);
    const stats = await readTables(every.send);
    expect(stats.find(({ tableName }) => tableName === "types")).toMatchObject({
      rowCount: 3,
      tableSizeBytes: expect.any(Number),
    });
    expect(stats.find(({ tableName }) => tableName === "rules")).toMatchObject({ rowCount: 1 });
    expect(stats.find(({ tableName }) => tableName === "every")).toEqual({
      schemaName: "",
      tableName: "every",
      totalSize: "N/A",
      totalSizeBytes: 0,
    });
  });
});

describe("the overview", () => {
  test("without the right to the status has the tables alone", async () => {
    const { send } = scripted((sql) => (sql === "SHOW TABLES" ? TABLES : DENIED));
    const overview = await readOverview(send, "32.1.3");
    expect(overview).toMatchObject({ uptime: "N/A", tableCount: 3 });
    expect(overview.startTime).toBeUndefined();
    expect(overview.metrics?.map(({ id, value }) => [id, value])).toEqual([
      ["tables", 2],
      ["distributed", 1],
      ["percolate", 0],
    ]);
  });

  test("tells how long the server has been up in minutes, and from one hour on in hours", async () => {
    const uptimeOf = async (seconds: string) => {
      const status = table(["Counter", "Value"], [["uptime", seconds]]);
      return (await readOverview(scripted((sql) => (sql === "SHOW TABLES" ? TABLES : status)).send, "32.1.3")).uptime;
    };
    expect(await Promise.all(["3540", "3600", "5400"].map(uptimeOf))).toEqual(["59.00m", "1.00h", "1.50h"]);
  });

  test("tells the nodes of each cluster, and leaves out a figure that is none", async () => {
    const status = table(
      ["Counter", "Value"],
      [
        ...[
          ["uptime", "90000"],
          ["queries", "-"],
          ["workers_total", "24"],
        ],
        ...[
          ["cluster_posts_size", "3"],
          ["cluster_a_b_size", "2"],
          ["cluster_posts_node_state", "synced"],
        ],
      ],
    );
    const { send } = scripted((sql) => (sql === "SHOW TABLES" ? TABLES : status));
    const { uptime, metrics } = await readOverview(send, "32.1.3");
    expect(uptime).toBe("25.00h");
    expect(metrics?.slice(3)).toEqual([
      { id: "workers-total", label: "Threads", value: 24 },
      { id: "cluster-1", label: "Nodes of the cluster posts", value: 3 },
      { id: "cluster-2", label: "Nodes of the cluster a_b", value: 2 },
    ]);
  });
});

test("sessions are the connections at work, each once, and none can be ended from here", async () => {
  const { send, asked } = scripted(() =>
    table(THREADS, [
      thread(7, "1.5s", "SELECT * FROM t"),
      thread(7, "1.4s", "SELECT * FROM t"),
      thread(8, "soon", "INSERT"),
      thread(9, "98us", "show_threads"),
      thread(10, "3m", "x"),
    ]),
  );
  const sessions = await readSessions(send, 2);
  expect(asked).toEqual(["SHOW THREADS OPTION columns=400"]);
  expect(sessions).toEqual([
    {
      ...{
        pid: "7",
        user: "",
        database: "Manticore",
        applicationName: "http",
        clientAddr: "10.0.0.1:5",
        state: "query",
      },
      ...{ activity: "active", query: "SELECT * FROM t", duration: "1.50s", durationMs: 1_500, terminable: false },
    },
    expect.objectContaining({ pid: "8", duration: "soon", durationMs: 0 }),
  ]);
  expect((await readSessions(send, 50)).map(({ duration }) => duration)).toEqual(["1.50s", "soon", "3.00m"]);
  expect((await refusal(readSessions(scripted(() => DENIED).send, 5))).kind).toBe("permission");
});

test("the first 200 tables are read, and one that is gone is left out", async () => {
  const rows = Array.from({ length: 230 }, (_, at) => [`t${at}`, "rt"]);
  const { send, asked } = scripted((sql) => {
    if (sql === "SHOW TABLES") return table(["Table", "Type"], rows);
    if (sql === "SHOW TABLE `t3` STATUS") return errorAnswer("SHOW TABLE STATUS requires an existing table");
    return table(
      ["Variable_name", "Value"],
      [
        ["indexed_documents", "5"],
        ["disk_bytes", "2048"],
      ],
    );
  });
  const stats = await readTables(send);
  expect([stats.length, asked.length]).toEqual([199, 201]);
  expect(stats[0]).toMatchObject({ tableName: "t0", rowCount: 5, tableSizeBytes: 2_048, totalSizeBytes: 2_048 });
  expect(stats.map(({ tableName }) => tableName)).not.toContain("t3");
});
