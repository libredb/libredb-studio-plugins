/** The panels over what the server's own tables answer, whole and to a user who may read few of them. */
import { describe, expect, test } from "bun:test";
import { TdengineError } from "../../src/errors";
import { readHealth, readOverview, readSessions, readStorage, versionOf } from "../../src/monitoring";
import type { Read, Row } from "../../src/reads";
import { VERSIONS } from "../helpers/captures";
import { capturedRead } from "../helpers/read";

function scripted(answers: Readonly<Record<string, readonly Row[] | Error>>): Read {
  return async (sql) => {
    const found = Object.entries(answers).find(([part]) => sql.includes(part))?.[1] ?? [];
    if (found instanceof Error) throw found;
    return { columns: [], rows: found };
  };
}
const refused = new TdengineError("permission", "no", 771);

test("a version is numbers with points, whatever stands behind them", () => {
  expect(["3.4.4.2.community", "3.3.8.8", "3.4.0"].map(versionOf)).toEqual(["3.4.4.2", "3.3.8.8", "3.4.0"]);
  expect(["", "3", "3.4.4.2 x", "99999.1.1", null, 3].map(versionOf)).toEqual(
    Array.from({ length: 6 }, () => undefined),
  );
});

test.each(VERSIONS)("TDengine %s names itself in its health", async (version) => {
  expect(await readHealth(capturedRead(version))).toMatchObject({
    description: `TDengine ${version}`,
    databaseSize: "N/A",
    slowQueries: [],
  });
});

test("a server that answers no version is TDengine all the same", async () => {
  expect((await readHealth(scripted({}))).description).toBe("TDengine");
});

describe("the overview", () => {
  test("holds what the server's tables say", async () => {
    const overview = await readOverview(
      scripted({
        reboot_time: [["2026-01-01T00:00:00.000Z", "2026-01-01T02:00:00.500Z"]],
        ins_disk_usage: [
          ["power", 2_048, 1_024],
          ["micro", 1_024, null],
        ],
        ins_tables: [[12]],
        perf_connections: [[3]],
        ins_dnodes: [[3, 2]],
        ins_: [[1]],
      }),
      "3.4.4.2",
    );
    expect(overview).toMatchObject({
      version: "3.4.4.2",
      uptime: "2.00h",
      databaseSizeBytes: 3_145_728,
      tableCount: 12,
      activeConnections: 3,
    });
    expect(overview.metrics?.map(({ id, value, status }) => [id, value, status])).toEqual([
      ["supertables", 1, undefined],
      ["databases", 1, undefined],
      ["streams", 1, undefined],
      ["nodes", 3, "warning"],
    ]);
    expect(overview.startTime).toEqual(new Date("2026-01-01T00:00:00.000Z"));
  });

  test("states no start while no node has told its own", async () => {
    for (const row of [
      [null, "2026-01-01T00:00:00.000Z"],
      ["2026-01-01T00:00:01.000Z", "2026-01-01T00:00:00.000Z"],
      [],
    ]) {
      const overview = await readOverview(scripted({ reboot_time: [row] }), "3.4.4.2");
      expect([overview.uptime, "startTime" in overview]).toEqual(["N/A", false]);
    }
  });

  test("leaves out what this user may not read, and ends with a broken connection", async () => {
    expect(await readOverview(scripted({ SELECT: refused }), "3.4.4.2")).toEqual({
      version: "3.4.4.2",
      uptime: "N/A",
      maxConnections: 0,
      databaseSize: "N/A",
      tableCount: 0,
      indexCount: 0,
      metrics: [],
    });
    await expect(readOverview(scripted({ SELECT: new TdengineError("connection", "cut") }), "x")).rejects.toThrow(
      "cut",
    );
  });
});

test("the storage is each database's, the log apart; a row without a size is left out", async () => {
  const rows: Row[] = [
    ["power", 2_048, 1],
    ["micro", "1024", null],
    ["odd", null, 1],
    [null, 1, 1],
  ];
  expect(
    (await readStorage(scripted({ ins_disk_usage: rows }))).map(({ name, sizeBytes, walSizeBytes }) => [
      name,
      sizeBytes,
      walSizeBytes,
    ]),
  ).toEqual([
    ["power", 2_097_152, 1_024],
    ["micro", 1_048_576, undefined],
  ]);
  await expect(readStorage(scripted({ ins_disk_usage: refused }))).rejects.toThrow("no");
});

describe("the running statements", () => {
  const row = (id: string, sql = "select 1"): Row => [
    id,
    "root",
    "app",
    "10.0.0.1:5",
    "2024-01-01T00:00:00.000Z",
    90_500_000,
    sql,
  ];

  test("are listed with who runs each and for how long, without the one that asks", async () => {
    let own = "";
    const read: Read = async (sql) => {
      own = sql;
      return {
        columns: [],
        rows: [row("1:2"), row("1:3", sql), [null, "root"], ["1:4", null, null, null, "never", null, "x"]],
      };
    };
    const [first, second, ...rest] = await readSessions(read);
    expect(first).toEqual({
      pid: "1:2",
      user: "root",
      database: "",
      applicationName: "app",
      clientAddr: "10.0.0.1:5",
      state: "active",
      activity: "active",
      query: "select 1",
      queryStart: new Date("2024-01-01T00:00:00.000Z"),
      duration: "1.51m",
      durationMs: 90_500,
      terminable: false,
    });
    expect(second).toEqual({
      pid: "1:4",
      user: "",
      database: "",
      state: "active",
      activity: "active",
      query: "x",
      duration: "0.00s",
      durationMs: 0,
      terminable: false,
    });
    expect(rest).toEqual([]);
    expect(own).toEndWith("LIMIT 201");
  });

  test("are as many as asked for at most", async () => {
    const rows = Array.from({ length: 6 }, (_, at) => row(`1:${at}`));
    expect(await readSessions(scripted({ perf_queries: rows }), 5)).toHaveLength(5);
  });
});
