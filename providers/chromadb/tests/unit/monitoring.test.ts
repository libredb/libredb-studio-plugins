/** Health and the panels: what the server states, and that a part of a sum is never shown as the whole. */
import { describe, expect, test } from "bun:test";
import { readHealth, readOverview, readTables } from "../../src/monitoring";
import type { ChromaRequest } from "../../src/routes";
import { ID } from "../helpers/fake-server";
import { NOT_ALLOWED, refused, scripted, Status } from "../helpers/scripted";

const named = (...names: string[]) => names.map((name) => ({ id: ID, name }));
const numbered = (count: number, prefix = "n") =>
  named(...Array.from({ length: count }, (_, at) => `${prefix}${String(at).padStart(4, "0")}`));

describe("health", () => {
  test("is the version and the round trip, and says that a server is not ready", async () => {
    const ready = { healthcheck: { is_executor_ready: true, is_log_client_ready: true } };
    expect(await readHealth(scripted(ready).send, "1.x")).toEqual({
      databaseSize: "N/A",
      cacheHitRatio: "N/A",
      slowQueries: [],
      activeSessions: [],
      description: "Chroma 1.x",
      roundTripMs: expect.any(Number) as unknown as number,
    });
    for (const status of [200, 503]) {
      const not = scripted({ healthcheck: new Status(status, { is_executor_ready: false }) });
      // oxlint-disable-next-line no-await-in-loop -- one status at a time, so a failure names its own.
      expect((await readHealth(not.send, "1.x")).description).toBe("Chroma 1.x, the server says it is not ready");
    }
    await expect(readHealth(scripted({ healthcheck: {} }).send, "1.x")).rejects.toThrow("not one of Chroma");
  });
});

describe("the overview", () => {
  const session = { version: "1.x", database: undefined };

  test("sums the collections of every database, or states those of the connection's one", async () => {
    const all = scripted({
      databases: named("a", "b"),
      collectionsCount: ({ database }: ChromaRequest) => (database === "a" ? 2 : 3),
    });
    expect(await readOverview(all.send, session)).toEqual({
      version: "1.x",
      uptime: "N/A",
      maxConnections: 0,
      databaseSize: "N/A",
      tableCount: 5,
      indexCount: 0,
      metrics: [{ id: "databases", label: "Databases", value: 2 }],
    });
    const one = scripted({ collectionsCount: "4" });
    expect(await readOverview(one.send, { ...session, database: "a" })).toMatchObject({ tableCount: 4, metrics: [] });
    expect(one.requests).toEqual([{ route: "collectionsCount", database: "a" }]);
  });

  test("of more than 100 databases counts no collections", async () => {
    const { send, routes } = scripted({ databases: numbered(101), collectionsCount: "1" });
    expect(await readOverview(send, session)).toMatchObject({ tableCount: 0, metrics: [{ value: 101 }] });
    expect(routes()).toEqual(["databases"]);
  });
});

describe("a database this sign-in may not read", () => {
  const unlessB = (answer: unknown) => (request: ChromaRequest) => (request.database === "b" ? NOT_ALLOWED() : answer);

  test("is left out of the tables, which are refused where it may read none", async () => {
    const databases = named("a", "b", "c");
    const { send } = scripted({ databases, collections: unlessB(named("x")), count: "1" });
    expect((await readTables(send, undefined)).map(({ schemaName }) => schemaName)).toEqual(["a", "c"]);
    for (const none of [
      { databases, collections: NOT_ALLOWED() },
      { databases, collections: named("x"), count: NOT_ALLOWED() },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal at a time, so a failure names its own.
      await expect(readTables(scripted(none).send, undefined)).rejects.toMatchObject({ kind: "permission" });
    }
  });

  test("leaves the overview without a number of collections, since the others are not all", async () => {
    const { send } = scripted({ databases: named("a", "b"), collectionsCount: unlessB(2) });
    expect(await readOverview(send, { version: "1.x", database: undefined })).toMatchObject({
      tableCount: 0,
      metrics: [{ value: 2 }],
    });
  });
});

describe("the tables", () => {
  test("are the first 100 collections over the databases, with their records counted", async () => {
    const { send, requests } = scripted({
      databases: named("a", "b", "c"),
      collections: ({ database }: ChromaRequest) => numbered(database === "a" ? 60 : 70, database),
      count: "7",
    });
    const tables = await readTables(send, undefined);
    expect(tables).toHaveLength(100);
    expect(tables[60]).toEqual({
      schemaName: "b",
      tableName: "b0000",
      rowCount: 7,
      totalSize: "N/A",
      totalSizeBytes: 0,
    });
    expect(requests.filter(({ route }) => route === "collections").map(({ database }) => database)).toEqual(["a", "b"]);
  });

  test("one that is gone, or that this sign-in may not read, is left out, and another failure is one", async () => {
    let at = 0;
    const gone = refused(404, "NotFoundError", "x", { route: "count", database: "a", id: ID });
    const answers = [gone, NOT_ALLOWED(), 1];
    const { send } = scripted({ collections: named("x", "y", "z"), count: () => answers[at++] });
    expect((await readTables(send, "a")).map(({ tableName }) => tableName)).toEqual(["z"]);
    const broken = scripted({ collections: named("x"), count: refused(500, "InternalError", "broken") });
    await expect(readTables(broken.send, "a")).rejects.toThrow("broken");
  });
});
