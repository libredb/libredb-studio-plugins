/** The health and the panels, over what the servers answered and to a user who may read few of them. */
import { describe, expect, test } from "bun:test";
import { IotdbError } from "../../src/errors";
import { newMark } from "../../src/mark";
import { readHealth, readOverview, readSessions, readStorage, versionOf } from "../../src/monitoring";
import type { WholeAnswer } from "../../src/reads";
import { VERSIONS } from "../helpers/captures";
import { overCaptures, scripted } from "../helpers/read";

const REFUSED = new IotdbError("permission", "no", 803);
const CASES = (["tree", "table"] as const).flatMap((dialect) =>
  VERSIONS[dialect].map((version) => ({ dialect, version })),
);
const one = (value: unknown): WholeAnswer => ({ columns: ["c"], rows: [[value]] });

test("a version is numbers with points, whatever stands behind a hyphen", () => {
  expect(["2.0.12", "1.3.7", "2.1.0-SNAPSHOT", "2.0"].map(versionOf)).toEqual(["2.0.12", "1.3.7", "2.1.0", "2.0"]);
  expect(["", "2", "2.0.12 x", "99999.1.1", null, 2].map(versionOf)).toEqual(
    Array.from({ length: 6 }, () => undefined),
  );
});

test.each(CASES)("the $dialect model of $version", async ({ dialect, version }) => {
  await overCaptures(version, dialect, async (read) => {
    expect((await readHealth(read)).description).toMatch(new RegExp(`^Apache IoTDB ${version} \\([0-9a-f]+\\)$`));
    const overview = await readOverview(read, dialect, version);
    expect(overview).toMatchObject({ version, uptime: "N/A", tableCount: dialect === "tree" ? 27 : 18 });
    const metrics = overview.metrics?.map(({ id, value }) => [id, value]);
    expect(metrics).toEqual(
      dialect === "tree"
        ? [
            ["databases", 2],
            ["series", 58],
            ["nodes", 2],
          ]
        : [
            ["databases", 3],
            ["nodes", 2],
          ],
    );
    expect(overview.activeConnections).toBe(dialect === "tree" ? undefined : 1);
    expect(await readSessions(read)).toEqual([]);
    for (const { name, sizeBytes } of await readStorage(read, dialect)) {
      expect([typeof name, sizeBytes >= 0]).toEqual(["string", true]);
    }
  });
});

describe("the overview", () => {
  test("leaves out what this user may not read, and goes on", async () => {
    const overview = await readOverview(
      scripted((sql) => (sql.startsWith("COUNT DEVICES") ? one("5") : REFUSED)),
      "tree",
      undefined,
    );
    expect(overview).toEqual({
      version: "N/A",
      uptime: "N/A",
      maxConnections: 0,
      databaseSize: "N/A",
      tableCount: 5,
      indexCount: 0,
      metrics: [],
    });
  });

  test("ends with a connection that broke", async () => {
    const broken = new IotdbError("connection", "gone");
    await expect(
      readOverview(
        scripted(() => broken),
        "tree",
        "2.0.12",
      ),
    ).rejects.toBe(broken);
  });

  test("marks a node that does not run, and adds the regions up", async () => {
    const overview = await readOverview(
      scripted((sql) => {
        if (sql === "SHOW CLUSTER")
          return {
            columns: ["NodeID", "Status"],
            rows: [
              ["0", "Running"],
              ["1", "Unknown"],
            ],
          };
        if (sql !== "SHOW DATA REGIONS") return one("1");
        return {
          columns: ["Database", "TsFileSize"],
          rows: [
            ["root.a", "1.50 KB"],
            ["root.b", "2.00 KB"],
          ],
        };
      }),
      "tree",
      "2.0.12",
    );
    expect(overview.metrics?.at(-1)).toEqual({ id: "nodes", label: "Nodes", value: 2, status: "warning" });
    expect(overview.databaseSizeBytes).toBe(3_500);
  });
});

test("the storage is by database, the largest first, and one of no known size is left out", async () => {
  const rows = [
    ["root.a", "1.00 KB"],
    ["root.b", "5.00 KB"],
    ["root.a", "1.00 KB"],
    ["root.c", "Unknown"],
    [null, "9.00 KB"],
  ];
  const tree = await readStorage(
    scripted(() => ({ columns: ["Database", "TsFileSize"], rows })),
    "tree",
  );
  expect(tree.map(({ name, sizeBytes }) => [name, sizeBytes])).toEqual([
    ["root.b", 5_000],
    ["root.a", 2_000],
  ]);
  const table = await readStorage(
    scripted(() => ({
      columns: ["a", "b"],
      rows: [
        ["x", "12"],
        ["y", -1],
      ],
    })),
    "table",
  );
  expect(table.map(({ name, sizeBytes }) => [name, sizeBytes])).toEqual([["x", 12]]);
});

describe("the statements that run", () => {
  const TREE = ["Time", "QueryId", "DataNodeId", "ElapsedTime", "Statement", "User", "ClientIp"];
  const listing = { columns: TREE, rows: [] };

  test("are shown without a run's mark, and without the one that asks", async () => {
    const rows = [
      ["2026-01-01T00:00:00.000Z", "1", 1, 75.5, `select 1${newMark()}`, "ada", "10.0.0.5"],
      ["2026-01-01T00:00:00.000Z", "2", 1, 0, "SHOW QUERIES", "ada", ""],
      ["no time", "3", 1, null, "select 2", "ada", null],
      ["no time", null, 1, 1, "select 3", "ada", null],
    ];
    const sessions = await readSessions(scripted(() => ({ ...listing, rows })));
    expect(sessions).toEqual([
      {
        pid: "1",
        user: "ada",
        database: "",
        clientAddr: "10.0.0.5",
        state: "active",
        activity: "active",
        query: "select 1",
        queryStart: new Date("2026-01-01T00:00:00.000Z"),
        duration: "1.26m",
        durationMs: 75_500,
        terminable: false,
      },
      expect.objectContaining({ pid: "3", duration: "0.00s" }),
    ]);
    expect(sessions[1]).not.toHaveProperty("queryStart");
  });

  test("are as many as are asked for, and two hundred at the most", async () => {
    const columns = ["query_id", "start_time", "elapsed_time", "statement", "user", "client_ip"];
    const rows = Array.from({ length: 300 }, (_, at) => [String(at), "", 7_200, "select 1", "ada", ""]);
    const read = scripted(() => ({ columns, rows }));
    expect(await readSessions(read, 3)).toHaveLength(3);
    expect(await readSessions(read)).toHaveLength(200);
    expect((await readSessions(read, 1_000))[0]).toMatchObject({ pid: "0", duration: "2.00h", user: "ada" });
    expect(await readSessions(read, 1_000)).toHaveLength(200);
  });
});
