/** Health and the panels: each figure where it is stated, and none in the place of one that is not. */
import { describe, expect, test } from "bun:test";
import { readHealth, readOverview, readTables } from "../../src/monitoring";
import { captured, VERSIONS } from "../helpers/captures";
import { NO_ADMIN, NOT_ALLOWED, refused, Status, scripted } from "../helpers/scripted";

const metricsOf = ({ metrics = [] }: Awaited<ReturnType<typeof readOverview>>) =>
  Object.fromEntries(metrics.map(({ id, value }) => [id, value]));
const info = (name: string, count: number, size: number) => ({
  key: name,
  info: { db_name: name, doc_count: count, doc_del_count: 1, sizes: { file: size } },
});

test("health says the version, and that a node is in maintenance mode", async () => {
  const up = await readHealth(scripted({ up: { status: "ok", seeds: {} } }).send, "3.5.4");
  expect(up).toMatchObject({ description: "CouchDB 3.5.4", databaseSize: "N/A" });
  const { send } = scripted({ up: new Status(404, { status: "maintenance_mode" }) });
  expect((await readHealth(send, "3.5.4")).description).toBe("CouchDB 3.5.4, this node is in maintenance mode");
  const left = scripted({ up: new Status(404, { status: "nolb" }) });
  expect((await readHealth(left.send, "3.5.4")).description).toBe("CouchDB 3.5.4, load balancers leave this node out");
  await expect(readHealth(scripted({ up: {} }).send, "3.5.4")).rejects.toMatchObject({ kind: "connection" });
});

describe.each(VERSIONS)("the panels of CouchDB %s", (version) => {
  const body = (target: string, sent?: string) => JSON.stringify(captured(version, target, sent).body);
  const NAMES = '{"keys":["a/b+c(d)$-_9","empty","events","large","many","shop","types","writes"]}';
  const { send, requests } = scripted({
    databases: () => body("GET /_all_dbs?limit=10001"),
    databaseInfos: () => body("POST /_dbs_info", NAMES),
    database: () => body("GET /shop"),
    system: () => body("GET /_node/_local/_system"),
    membership: () => body("GET /_membership"),
    tasks: () => body("GET /_active_tasks"),
  });

  test("the overview of every database", async () => {
    const overview = await readOverview(send, { version, database: undefined });
    expect(overview).toMatchObject({ version, tableCount: 8, indexCount: 0, maxConnections: 0 });
    expect(overview.uptime).toMatch(/^\d+\.\d\ds$/);
    expect(overview.databaseSizeBytes).toBeGreaterThan(1_000);
    expect(metricsOf(overview)).toMatchObject({ nodes: 1, "nodes-connected": 1, tasks: 0 });
    expect(requests.find(({ route }) => route === "databaseInfos")?.body).toBe(NAMES);
  });

  test("the overview of the connection's one database, and its table", async () => {
    const overview = await readOverview(send, { version, database: "shop" });
    expect(overview.tableCount).toBe(1);
    expect(metricsOf(overview)).toMatchObject({ documents: 6 });
    expect(await readTables(send, "shop")).toEqual([
      expect.objectContaining({ schemaName: "shop", tableName: "_all_docs", rowCount: 6, deadRowCount: 0 }),
    ]);
  });

  test("a table for each database", async () => {
    const tables = await readTables(send, undefined);
    expect(tables.map(({ schemaName }) => schemaName)).toEqual((JSON.parse(NAMES) as { keys: string[] }).keys);
  });

  test("a database that is gone is left out", async () => {
    const some = scripted({
      databases: ["shop", "nope"],
      databaseInfos: () => body("POST /_dbs_info", '{"keys":["shop","nope"]}'),
    });
    expect((await readTables(some.send, undefined)).map(({ schemaName }) => schemaName)).toEqual(["shop"]);
  });
});

describe("a figure", () => {
  const all = { databases: ["a", "b"], databaseInfos: [info("a", 2, 10), info("b", 3, 20)] };

  test("the user may not read is not there", async () => {
    const nothing = scripted({
      ...{ databases: NO_ADMIN(), system: NO_ADMIN(), membership: NOT_ALLOWED(), tasks: NO_ADMIN() },
    });
    expect(await readOverview(nothing.send, { version: "3.5.4", database: undefined })).toEqual({
      ...{ version: "3.5.4", uptime: "N/A", maxConnections: 0, databaseSize: "N/A", tableCount: 0, indexCount: 0 },
      metrics: [],
    });
    await expect(readTables(nothing.send, undefined)).rejects.toMatchObject({ kind: "permission" });
  });

  test("that is no permission's matter ends the panel", async () => {
    const { send } = scripted({ ...all, system: refused(500, "e", "broken"), membership: {}, tasks: [] });
    await expect(readOverview(send, { version: "3.5.4", database: undefined })).rejects.toMatchObject({
      kind: "database",
    });
  });

  test("of a part of the databases is not shown as that of all", async () => {
    const names = Array.from({ length: 101 }, (_, at) => `d${at}`);
    const { send, requests } = scripted({ databases: names, system: {}, membership: {}, tasks: [] });
    const overview = await readOverview(send, { version: "3.5.4", database: undefined });
    expect(overview).toMatchObject({ tableCount: 101, databaseSize: "N/A" });
    expect(metricsOf(overview)).toEqual({ tasks: 0 });
    expect(requests.map(({ route }) => route)).not.toContain("databaseInfos");
  });

  test("one database does not state is not there, and is left out of the sum", async () => {
    const { send } = scripted({
      ...{ databases: ["a", "b"], databaseInfos: [info("a", 2, 10), { info: { db_name: "b" } }] },
      ...{ system: {}, membership: {}, tasks: {} },
    });
    const overview = await readOverview(send, { version: "3.5.4", database: undefined });
    expect([overview.databaseSize, metricsOf(overview)]).toEqual(["N/A", {}]);
    const a = { rowCount: 2, deadRowCount: 1, tableSizeBytes: 10, tableSize: "10 B" };
    expect(await readTables(send, undefined)).toEqual([
      { schemaName: "a", tableName: "_all_docs", ...a, totalSize: "10 B", totalSizeBytes: 10 },
      { schemaName: "b", tableName: "_all_docs", totalSize: "N/A", totalSizeBytes: 0 },
    ]);
  });

  test("is the sum of the databases, and running tasks are counted by type and never named", async () => {
    const secret = "https://name:word@other.example/db";
    const { send } = scripted({
      ...all,
      system: { uptime: 7_200 },
      membership: { all_nodes: ["a", "b"], cluster_nodes: ["a", "b", "c"] },
      tasks: [
        { type: "replication", source: secret },
        { type: "view_compaction" },
        { type: "view_compaction" },
        { type: "other" },
        null,
      ],
    });
    const overview = await readOverview(send, { version: "3.5.4", database: undefined });
    expect(overview).toMatchObject({ uptime: "2.00h", databaseSizeBytes: 30, databaseSize: "30 B" });
    expect(metricsOf(overview)).toEqual({
      documents: 5,
      nodes: 3,
      "nodes-connected": 2,
      tasks: 5,
      "tasks-view-compaction": 2,
      "tasks-replication": 1,
    });
    expect(JSON.stringify(overview)).not.toContain("other.example");
  });

  test("of a server without a database is 0, and one in minutes is read so", async () => {
    const { send } = scripted({ databases: [], system: { uptime: 90 }, membership: {}, tasks: [] });
    const overview = await readOverview(send, { version: "3.5.4", database: undefined });
    expect(overview).toMatchObject({ uptime: "1.50m", tableCount: 0, databaseSizeBytes: 0 });
  });

  test.each([{ database: () => null }, { databases: ["a", "b"], databaseInfos: {} }])(
    "of another shape is not CouchDB's",
    async (replies) => {
      const database = "database" in replies ? "a" : undefined;
      await expect(readTables(scripted(replies).send, database)).rejects.toMatchObject({ kind: "connection" });
    },
  );
});
