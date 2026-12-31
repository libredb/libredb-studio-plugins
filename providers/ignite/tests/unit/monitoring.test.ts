/** Health and the panels, over what each engine of each version answered and what it may leave out. */
import { describe, expect, test } from "bun:test";
import { AnswerError, ConnectionLostError } from "../../src/errors";
import { readHealth, readOverview, readSessions, readStorage, readVersion } from "../../src/monitoring";
import type { Read } from "../../src/reads";
import { CLUSTER_INACTIVE } from "../../src/refusals";
import { Moment } from "../../src/values";
import { capturedRead, SERVERS } from "../helpers/captures";
import { NODE } from "../helpers/fake-ignite";

const answering =
  (rowsOf: (sql: string) => readonly (readonly unknown[])[] | Error): Read =>
  async (sql) => {
    const rows = rowsOf(sql);
    if (rows instanceof Error) throw rows;
    return { columns: [], rows: rows as never };
  };
const no = new AnswerError("permission", "no", "1");

describe.each(SERVERS)("%s", (server) => {
  const read = capturedRead(server);
  const version = server.split("-")[0]!;

  test("names its version", async () => {
    expect(await readVersion(read, NODE)).toBe(version);
    expect(await readHealth(read, NODE)).toMatchObject({
      description: `Apache Ignite ${version}`,
      databaseSize: "N/A",
      slowQueries: [],
      activeSessions: [],
    });
  });

  test("fills the overview", async () => {
    const overview = await readOverview(read, NODE);
    expect(overview).toMatchObject({ version, tableCount: 9, maxConnections: 0 });
    expect(overview.indexCount).toBeGreaterThan(8);
    expect(overview.activeConnections).toBeGreaterThanOrEqual(1);
    expect(overview.databaseSizeBytes).toBeGreaterThan(1_000_000);
    expect(overview.uptime).toMatch(/^\d+\.\d\d[sm]$/);
    expect(overview.metrics!.map(({ id, unit }) => [id, unit])).toEqual([
      ["server-nodes", undefined],
      ["client-nodes", undefined],
      ["heap-used", "bytes"],
      ["heap-most", "bytes"],
      ["cpu-load", "percent"],
    ]);
    expect(overview.metrics!.slice(0, 2).map(({ value }) => value)).toEqual([1, 0]);
  });

  test("lists the caches by size, those without a table among them, and its own statement never", async () => {
    const storage = await readStorage(read);
    expect(storage.map(({ name }) => name)).toEqual(expect.arrayContaining(["city_cache", "personCache"]) as never);
    const sizes = storage.map(({ sizeBytes }) => sizeBytes ?? 0);
    expect(sizes).toEqual(sizes.toSorted((one, other) => other - one));
    expect(await readSessions(read, 50)).toEqual([]);
  });
});

describe("the statements that run", () => {
  const LISTING =
    "SELECT QUERY_ID, CAST(SQL AS VARCHAR(2000)), START_TIME, DURATION, INITIATOR_ID FROM SYS.SQL_QUERIES";
  const row = (id: string, sql: string, initiator = "cli:10.0.0.7:58548@ann@b") => [
    id,
    sql,
    new Moment("TIMESTAMP", 1_000, 0),
    2_500,
    initiator,
  ];

  test("are told with whose they are", async () => {
    const rows = [row("a_1", "SELECT 2"), row("a_2", "SELECT 1", "jdbc-thin:10.0.0.8:1")];
    const [first, second] = await readSessions(answering(() => rows));
    expect(first).toMatchObject({
      pid: "a_1",
      user: "ann@b",
      clientAddr: "10.0.0.7:58548",
      queryStart: new Date(1_000),
      duration: "2.50s",
      durationMs: 2_500,
      terminable: false,
    });
    expect(first!.query).toBe("SELECT 2");
    expect([second!.user, second!.clientAddr]).toEqual(["", "10.0.0.8:1"]);
  });

  test("are as many as were asked for, without the one that asks", async () => {
    const own = [LISTING, LISTING.replace("SELECT ", "SELECT\n  ").replaceAll(/\b([A-Z_]+)\b(?=,)/g, '"$1"')];
    const rows = [row("a_1", own[0]!), row("a_2", own[1]!), ...["3", "4", "5"].map((id) => row(id, "SELECT 1"))];
    expect(
      (
        await readSessions(
          answering(() => rows),
          2,
        )
      ).map(({ pid }) => pid),
    ).toEqual(["3", "4"]);
    const asked: string[] = [];
    await readSessions(
      answering((sql) => {
        asked.push(sql);
        return [];
      }),
      5_000,
    );
    expect(asked[0]).toEndWith("LIMIT 201");
    // The server cuts them: the texts of 200 statements may each have as many bytes as a statement takes.
    expect(asked[0]).toContain(" CAST(SQL AS VARCHAR(2000)),");
  });
});

describe("what the server does not give", () => {
  test("is left out, or 0 where the contract wants a number", async () => {
    expect(
      await readOverview(
        answering((sql) => (sql.includes("VERSION") ? [["odd"]] : no)),
        NODE,
      ),
    ).toEqual({
      version: "N/A",
      uptime: "N/A",
      maxConnections: 0,
      databaseSize: "N/A",
      tableCount: 0,
      indexCount: 0,
      metrics: [],
    });
    expect(
      (
        await readHealth(
          answering(() => []),
          NODE,
        )
      ).description,
    ).toBe("Apache Ignite");
  });

  test("GridGain is told by its own name", async () => {
    const read = answering(() => [["8.9.41#20260601-sha1:00000000"]]);
    expect((await readHealth(read, NODE)).description).toBe("GridGain 8.9.41");
  });

  test("a size that is no number is no size, and a long time has its unit", async () => {
    const read = answering((sql) =>
      sql.includes("UPTIME")
        ? [[7_200_000, -1, null, 0.5]]
        : sql.includes("METRICS")
          ? [["io.dataregion.a.x", "?"]]
          : [["12"]],
    );
    const overview = await readOverview(read, NODE);
    expect([overview.uptime, overview.databaseSize, overview.tableCount]).toEqual(["2.00h", "N/A", 12]);
    expect(overview.metrics!.map(({ id }) => id)).toEqual(["server-nodes", "client-nodes", "cpu-load"]);
    expect(overview.metrics!.at(-1)!.value).toBe(50);
  });

  test("a cluster that is not active is told as the health of it, and a broken connection is an error", async () => {
    const inactive = new AnswerError("connection", CLUSTER_INACTIVE, "1");
    expect(
      (
        await readHealth(
          answering(() => inactive),
          NODE,
        )
      ).description,
    ).toBe(`Apache Ignite. ${CLUSTER_INACTIVE}`);
    const lost = new ConnectionLostError();
    const failure = (work: Promise<unknown>) => work.catch((error: unknown) => error);
    const without = answering((sql) => (sql.includes("io.dataregion") ? lost : []));
    expect(await failure(readOverview(without, NODE))).toBe(lost);
    expect(
      await failure(
        readHealth(
          answering(() => lost),
          NODE,
        ),
      ),
    ).toBe(lost);
    for (const word of ["UPTIME", "METRICS", "COUNT"]) {
      const read = answering((sql) => (sql.includes(word) ? lost : []));
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await failure(readOverview(read, NODE))).toBe(lost);
    }
  });
});
