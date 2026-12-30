/** Health, the panels and the cautions over what the server's views say. */
import { describe, expect, test } from "bun:test";
import { cautionsOf } from "../../src/cautions";
import { connectionError, ExasolError } from "../../src/errors";
import { readHealth, readOverview, readSessions, readStorage, readTables } from "../../src/monitoring";
import { scripted } from "../helpers/read";

const REFUSED = new ExasolError("permission", "This user may not do that.", "42500");

test("health names the release and is one round trip", async () => {
  const { read, asked } = scripted({ databaseProductVersion: [["2026.2.0-nano.9"]] });
  expect(await readHealth(read, [])).toMatchObject({ description: "Exasol 2026.2.0-nano.9", databaseSize: "N/A" });
  expect(asked).toHaveLength(1);
  expect((await readHealth(scripted({}).read, [])).description).toBe("Exasol");
  const repeating = scripted({ databaseProductVersion: [["2026 pass word"]] });
  expect((await readHealth(repeating.read, ["pass word"])).description).toStartWith(
    "Exasol (the server's text was withheld",
  );
});

describe("the overview", () => {
  test("has the figures the server gives", async () => {
    const { read } = scripted({
      "COUNT(*) FROM SYS.EXA_ALL_SESSIONS": [[3]],
      "COUNT(*) FROM SYS.EXA_ALL_TABLES": [[12]],
      EXA_ALL_OBJECT_SIZES: [["1048576"]],
      EXA_MONITOR_LAST_DAY: [["0.4", "536.5"]],
    });
    expect(await readOverview(read, "2026.2.0")).toEqual({
      version: "2026.2.0",
      uptime: "N/A",
      activeConnections: 3,
      maxConnections: 0,
      databaseSize: "1 MB",
      databaseSizeBytes: 1_048_576,
      tableCount: 12,
      indexCount: 0,
      metrics: [
        { id: "cpu", label: "CPU", value: 0.4, unit: "percent" },
        { id: "temporary-memory", label: "Temporary memory", value: 562_561_024, unit: "bytes" },
      ],
    });
  });

  test("leaves out what this user may not read, and what is not there", async () => {
    const { read } = scripted({ "COUNT(*)": REFUSED, EXA_MONITOR_LAST_DAY: REFUSED, SUM: [[null]] });
    expect(await readOverview(read, "N/A")).toEqual({
      version: "N/A",
      uptime: "N/A",
      maxConnections: 0,
      databaseSize: "N/A",
      tableCount: 0,
      indexCount: 0,
      metrics: [],
    });
  });

  test("does not take a connection that ended for a figure that is missing", async () => {
    const lost = connectionError("The connection ended.");
    await expect(readOverview(scripted({ SUM: lost }).read, "")).rejects.toBe(lost);
  });
});

test("a session is active, idle, or waits for another one", async () => {
  const { read, asked } = scripted({
    EXA_ALL_SESSIONS: [
      ["1885962860910280704", "SYS", "EXECUTE SQL", "SELECT", "1:02:03", null, "client 1 "],
      [18, "READER", "IDLE", "NOT SPECIFIED", "0:00:00", null, " "],
      ["20", "W", "EXECUTE SQL", "INSERT", "0:00:09", "Waiting for session 18", null],
      ["21", "K", "KILLING", "SELECT", null, null, null],
    ],
  });
  const base = { database: "", terminable: false };
  expect(await readSessions(read, 50)).toEqual([
    {
      ...base,
      pid: "1885962860910280704",
      user: "SYS",
      applicationName: "client 1",
      state: "EXECUTE SQL",
      activity: "active",
      query: "SELECT",
      duration: "1:02:03",
      durationMs: 3_723_000,
    },
    {
      ...base,
      pid: "18",
      user: "READER",
      state: "IDLE",
      activity: "idle",
      query: "",
      duration: "0:00:00",
      durationMs: 0,
    },
    {
      ...base,
      pid: "20",
      user: "W",
      state: "EXECUTE SQL",
      activity: "waiting",
      query: "INSERT",
      duration: "0:00:09",
      durationMs: 9_000,
      blocked: true,
      waitEvent: "Waiting for session 18",
    },
    {
      ...base,
      pid: "21",
      user: "K",
      state: "KILLING",
      activity: "other",
      query: "SELECT",
      duration: "",
      durationMs: 0,
    },
  ]);
  expect(asked[0]).toEndWith("LIMIT 50");
  expect(asked[0]).toContain("SESSION_ID <> 4 AND SESSION_ID <> CURRENT_SESSION");
  await readSessions(read, 5_000);
  expect(asked[1]).toEndWith("LIMIT 200");
});

test("tables and schemas have their sizes, and one without a size is still listed as a table", async () => {
  const { read, asked } = scripted({
    EXA_ALL_TABLES: [
      ["S", "A", 7, 2_048],
      ["S", "V", null, null],
    ],
    "OBJECT_TYPE = 'SCHEMA'": [
      ["S", 2_048],
      ["X", null],
    ],
  });
  expect(await readTables(read, "it's")).toEqual([
    { schemaName: "S", tableName: "A", rowCount: 7, totalSize: "2 KB", totalSizeBytes: 2_048 },
    { schemaName: "S", tableName: "V", totalSize: "N/A", totalSizeBytes: 0 },
  ]);
  await readTables(read, undefined);
  expect(asked[0]).toContain("WHERE T.TABLE_SCHEMA = 'it''s' ORDER BY");
  expect(asked[1]).not.toContain("WHERE");
  expect(await readStorage(read)).toEqual([{ name: "S", size: "2 KB", sizeBytes: 2_048 }]);
});

describe("the cautions", () => {
  const CONNECTION = { options: { user: "reader", password: "x" }, readOnly: true, release: "2026.2.0-nano.9" };
  const ids = async (answers: Parameters<typeof scripted>[0], more: object = {}) =>
    (await cautionsOf(scripted(answers).read, { ...CONNECTION, ...more })).map(({ id }) => id);

  test("are none for a user who may only read, on a tested release", async () => {
    expect(await ids({ EXA_SESSION_PRIVS: [[0]], EXA_PARAMETERS: [[null]] })).toEqual([]);
  });

  test("name the password everyone knows, for any spelling of the user", async () => {
    for (const user of ["sys", "SYS", "Sys"]) {
      expect(await ids({}, { options: { user, password: "exasol" } })).toEqual(["default-password"]);
    }
    expect(await ids({}, { options: { user: "sys", password: "Exasol" } })).toEqual([]);
    expect(await ids({}, { options: { user: "reader", password: "exasol" } })).toEqual([]);
  });

  test("name rights that go beyond a read, and a pre-processor, only where the connection is read-only", async () => {
    const answers = { EXA_SESSION_PRIVS: [[3]], EXA_PARAMETERS: [["P.PRE"]] };
    expect(await ids(answers)).toEqual(["rights-beyond-reading", "preprocessor-off"]);
    const writing = scripted(answers);
    expect(await cautionsOf(writing.read, { ...CONNECTION, readOnly: false })).toEqual([]);
    expect(writing.asked).toEqual([]);
  });

  test("are left out where the server does not say", async () => {
    expect(await ids({ EXA_SESSION_PRIVS: REFUSED, EXA_PARAMETERS: REFUSED })).toEqual([]);
    const lost = connectionError("The connection ended.");
    await expect(ids({ EXA_SESSION_PRIVS: lost })).rejects.toBe(lost);
  });

  test("name another release, and one the server does not name", async () => {
    for (const [release, shown] of [
      ["2025.1.4", "This server is Exasol 2025.1.4."],
      ["2026.20.0", "This server is Exasol 2026.20.0."],
      ["", "This server is Exasol of a version it does not name."],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const [caution] = await cautionsOf(scripted({}).read, { ...CONNECTION, release });
      expect(caution).toEqual({ id: "version-not-tested", text: `${shown} The provider has been tested with 2026.2.` });
    }
  });
});
