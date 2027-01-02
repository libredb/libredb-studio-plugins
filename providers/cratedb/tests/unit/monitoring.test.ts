/** The panels: what is left out where this user may not read it, and a running statement's text that is not shown. */
import { describe, expect, test } from "bun:test";
import { CratedbError } from "../../src/errors";
import { newMark } from "../../src/mark";
import { readOverview, readSessions, readTables } from "../../src/monitoring";
import { secretForms, serverText } from "../../src/server-text";
import { scripted } from "../helpers/captures";
import { PASSWORD } from "../helpers/credentials";

const filtered = (text: string): string => serverText(text, secretForms([PASSWORD]));
const SESSION = ["id text", "username text", "started timestamptz", "stmt text", "node text"];
const ID = "5ab5ae06-7a3a-b4f0-4d0c-0f0d5b4a4a4a";

describe("a running statement", () => {
  const shownOf = async (stmt: string): Promise<string | undefined> => {
    const { send } = scripted(() => [SESSION, [[ID, "ann", 0, stmt, "n1"]]]);
    return (await readSessions(send, 50, filtered))[0]?.query;
  };

  test.each([
    "select 1",
    "WITH a AS (SELECT 1) SELECT * FROM a",
    "insert into t values (1)",
    "update t set a = 1",
    "delete from t",
    "refresh table t",
    "explain analyze select 1",
    "explain insert into t values (1)",
  ])("%j is shown", async (stmt) => {
    expect(await shownOf(stmt)).toBe(stmt);
    expect(await shownOf(`${newMark()}${stmt}`)).toBe(stmt);
  });

  test.each([
    ["create user a with (password = 'made-up')", "CREATE"],
    ["ALTER USER a SET (password = 'made-up')", "ALTER"],
    ["create user mapping for a server b options (password 'made-up')", "CREATE"],
    ["copy t to 's3://made-up:made-up@bucket'", "COPY"],
    ["explain copy t from 's3://made-up:made-up@bucket'", "EXPLAIN"],
    ["/* made-up */ set global a = 'made-up'", "SET"],
    ["explain create user a with (password = 'made-up')", "EXPLAIN"],
    ["sel\u00e9ct 'made-up'", ""],
    ["/* made-up", ""],
  ])("%j is not, since it can hold a password or a key", async (stmt, word) => {
    expect(await shownOf(stmt)).toBe(`${word} (text not shown)`.trim());
  });

  test.each([
    ["select 1; create user a with (password = 'made-up')", "select 1;"],
    ["insert into t values (1);copy t to 's3://made-up:made-up@bucket'", "insert into t values (1);"],
    ["explain select 1; -- b\ncreate user a with (password = 'made-up')", "explain select 1;"],
    ["select ';' from t where a = 'made-up'", "select ';"],
  ])("%j is shown up to its first semicolon, since another statement can follow", async (stmt, shown) => {
    expect(await shownOf(stmt)).toBe(`${shown} (the rest is not shown)`);
  });

  test("that ends in a semicolon is shown whole", async () => {
    expect(await shownOf("select 1 ;\n")).toBe("select 1 ;\n");
  });

  test("with the password of the connection is withheld, and a long one is cut", async () => {
    expect(await shownOf(`select '${PASSWORD}'`)).toStartWith("(the server's text was withheld");
    const atTheCut = `select '${"x".repeat(9_991 - PASSWORD.length / 2)}${PASSWORD}'`;
    expect(await shownOf(atTheCut)).toStartWith("(the server's text was withheld");
    expect(await shownOf(`select '${"x".repeat(50_000)}'`)).toHaveLength(10_000);
  });
});

describe("the sessions", () => {
  test("are those of the others, oldest first, each as it is", async () => {
    let asking = "";
    const { send } = scripted((sql) => {
      asking = sql;
      return [
        SESSION,
        [
          [ID, `a${PASSWORD}`, Date.now() - 90_000, "select 1", PASSWORD],
          [ID, null, null, "select 2", null],
          [ID, "ann", 0, sql, "n1"],
          [ID, "ann", 0, "select 3", "n1"],
        ],
      ];
    });
    const sessions = await readSessions(send, 3, filtered);
    expect(asking).toEndWith("ORDER BY started LIMIT 10");
    expect(sessions.map(({ query }) => query)).toEqual(["select 1", "select 2", "select 3"]);
    expect(sessions[0]).toMatchObject({ pid: ID, state: "running", activity: "active", terminable: false });
    expect(sessions[0]?.duration).toMatch(/^1\.5\dm$/);
    expect(JSON.stringify(sessions)).not.toContain(PASSWORD);
    expect(sessions[1]).toMatchObject({ user: "", durationMs: 0, duration: "0ms" });
    expect(sessions[1]).not.toHaveProperty("queryStart");
    // Studio takes no other member of a row, and no session can be ended from the panel.
    expect(Object.keys(sessions[0] ?? {}).sort()).toEqual([
      ...["activity", "applicationName", "database", "duration", "durationMs", "pid", "query", "queryStart", "state"],
      ...["terminable", "user"],
    ]);
  });
});

/** One column and no row. */
const NO_ROWS: readonly [readonly string[], readonly unknown[][]] = [["n bigint"], []];

test("the questions of the other panels are no sessions, and take no place of one", async () => {
  const texts: string[] = [];
  const noting = scripted((sql) => {
    texts.push(sql);
    return NO_ROWS;
  });
  await readOverview(noting.send, "6.5.4");
  await readTables(noting.send);
  const { send } = scripted((sql) => {
    const all = [...texts, sql, "select 1", "select 2"].map((stmt) => [ID, "ann", 0, stmt, "n1"]);
    return [SESSION, all.slice(0, Number(/LIMIT (\d+)$/.exec(sql)?.[1]))];
  });
  expect(texts).toHaveLength(6);
  expect((await readSessions(send, 2, filtered)).map(({ query }) => query)).toEqual(["select 1", "select 2"]);
});

describe("the overview", () => {
  const ALL = (sql: string): readonly [readonly string[], readonly (readonly unknown[])[]] => {
    if (sql.includes("postmaster")) return [["started timestamptz"], [[Date.now() - 7_200_000]]];
    if (sql.includes("information_schema.tables"))
      return [
        ["kind text", "n bigint"],
        [
          ["BASE TABLE", 4],
          ["VIEW", 1],
        ],
      ];
    if (sql.includes("sys.shards")) return [["bytes bigint", "n bigint"], [[2_048, 9]]];
    if (sql.includes("sys.nodes")) return [["n bigint", "heap double", "disk double"], [[3, 41.26, 90]]];
    return [["missing bigint", "under bigint"], [[2, 0]]];
  };

  test("has each figure the server gives", async () => {
    const overview = await readOverview(scripted(ALL).send, "6.5.4");
    expect(overview).toMatchObject({ version: "6.5.4", uptime: "2.00h", databaseSizeBytes: 2_048, tableCount: 4 });
    const figures = overview.metrics?.map(({ id, value, unit, status }) => [id, value, unit ?? status]);
    expect(figures).toEqual([
      ["tables", 4, undefined],
      ["views", 1, undefined],
      ["shards", 9, undefined],
      ["missing-shards", 2, "warning"],
      ["under-replicated-shards", 0, undefined],
      ["nodes", 3, undefined],
      ["heap", 41.3, "percent"],
      ["disk", 90, "percent"],
    ]);
  });

  test("leaves out what this user may not read, and answers no 0 for it", async () => {
    const { send } = scripted(ALL);
    const overview = await readOverview(
      (request) =>
        request.sql.includes("FROM sys.")
          ? Promise.reject(new CratedbError("query", "unknown", { status: 404, code: 4045 }))
          : send(request),
      "6.5.4",
    );
    expect(overview.metrics?.map(({ id }) => id)).toEqual(["tables", "views"]);
    expect(overview).toMatchObject({ databaseSize: "N/A" });
    expect(overview).not.toHaveProperty("databaseSizeBytes");
  });

  test("of an empty server is 0, and a time that is none is left out", async () => {
    const { send } = scripted((sql) =>
      sql.includes("sys.nodes") || sql.includes("information_schema")
        ? ALL(sql)
        : [
            ["started text", "bytes bigint", "n bigint", "missing bigint", "under bigint"],
            [["x", null, 0, null, null]],
          ],
    );
    const overview = await readOverview(send, "6.5.4");
    expect(overview).toMatchObject({ uptime: "N/A", databaseSizeBytes: 0 });
    expect(overview).not.toHaveProperty("startTime");
    expect(overview.metrics?.slice(2, 5).map(({ value }) => value)).toEqual([0, 0, 0]);
  });

  test("fails where the server fails", async () => {
    const broken = new CratedbError("connection", "gone");
    await expect(readOverview(() => Promise.reject(broken), "6.5.4")).rejects.toBe(broken);
  });
});

test("the tables have the rows of the primary shards, and a figure that is none is left out", async () => {
  const rows = [
    ["doc", "a", 5, 2_048],
    ["doc", "b", null, null],
  ];
  const { send } = scripted(() => [["s text", "t text", "n bigint", "bytes bigint"], rows]);
  expect(await readTables(send)).toMatchObject([
    { schemaName: "doc", tableName: "a", rowCount: 5, tableSizeBytes: 2_048, totalSizeBytes: 2_048 },
    { schemaName: "doc", tableName: "b", totalSize: "N/A" },
  ]);
});
