/** Health, the two panels, and what of the server's state they may show. */
import { describe, expect, test } from "bun:test";
import { readHealth, readMode, readOverview, readTables } from "../../src/monitoring";
import { refused, scripted } from "../helpers/scripted";

const SYSTEM = {
  mode: "std",
  zkHost: "10.0.0.5:9983",
  lucene: { "solr-spec-version": "10.1.0", "solr-impl-version": "10.1.0 abc - somebody" },
  jvm: {
    jmx: { startTime: "2026-12-28T16:14:56.853Z", upTimeMS: 93_784_000, commandLineArgs: ["-DSTOP.KEY=hidden"] },
    memory: { raw: { used: 100, max: 1_073_741_824 } },
  },
  system: { uptime: "a word of the machine" },
};
const hidden = ["10.0.0.5", "STOP.KEY", "hidden", "somebody", "a word of the machine"];
const denied = (request: object) => refused(403, request as never);
const CORES = {
  status: {
    b: { index: { numDocs: 5, deletedDocs: 1, sizeInBytes: 2_048 } },
    a: { index: { numDocs: 0, deletedDocs: 0, sizeInBytes: 69 } },
  },
};
const size = (...sizes: (number | undefined)[]) => ({
  shards: Object.fromEntries(
    sizes.map((sizeInGB, at) => [`shard${at}`, { leader: { segInfos: { info: { core: { sizeInGB } } } } }]),
  ),
});
const asItIs = (text: string) => text;
const count = (numFound: number) => ({ response: { numFound, docs: [] } });

describe("the mode", () => {
  test("is the server's word", async () => {
    expect(await readMode(scripted({ system: SYSTEM }).send, asItIs)).toEqual({ mode: "std", version: "10.1.0" });
    const cloud = scripted({ system: { ...SYSTEM, mode: "solrcloud" } });
    expect(await readMode(cloud.send, asItIs)).toEqual({ mode: "solrcloud", version: "10.1.0" });
    expect(cloud.requests).toHaveLength(1);
  });

  test("is read from the listing where this user may not read the state", async () => {
    const mode = async (collections: object, cores: object = denied) =>
      (await readMode(scripted({ system: denied, collections, cores } as never).send, asItIs)).mode;
    expect(await mode({ collections: [] })).toBe("solrcloud");
    expect(await mode((request: object) => refused(400, request as never, "not running in SolrCloud mode"))).toBe(
      "std",
    );
    expect(await mode(denied)).toBe("unknown");
    // A user may list the cores alone, and a core of a SolrCloud is a replica.
    expect(await mode(denied, { status: { a: { name: "a" } } })).toBe("std");
    expect(await mode(denied, { status: { a_shard1_replica_n1: { cloud: { collection: "a" } } } })).toBe("unknown");
    expect(await mode(denied, { status: {} })).toBe("unknown");
    await expect(mode((request: object) => refused(500, request as never, "broken"))).rejects.toThrow("broken");
  });

  test("of a server that states no version is not Solr's", async () => {
    await expect(readMode(scripted({ system: { mode: "std" } }).send, asItIs)).rejects.toThrow("not one of Solr");
  });
});

test("health names the version and the mode, and nothing else of the state", async () => {
  const health = await readHealth(scripted({ system: SYSTEM }).send, asItIs);
  expect(health).toMatchObject({ description: "Solr 10.1.0, standalone", databaseSize: "N/A", cacheHitRatio: "N/A" });
  expect(health.roundTripMs).toBeNumber();
  for (const text of hidden) expect(JSON.stringify(health)).not.toContain(text);
  const cloud = await readHealth(scripted({ system: { ...SYSTEM, mode: "solrcloud" } }).send, asItIs);
  expect(cloud.description).toBe("Solr 10.1.0, SolrCloud");
  const narrow = await readHealth(scripted({ system: denied }).send, asItIs);
  expect(narrow.description).toBe("This user may not read the server's state");
});

test("health is refused where the server refuses the sign-in", async () => {
  const { send } = scripted({ system: (request) => refused(401, request) });
  await expect(readHealth(send, asItIs)).rejects.toMatchObject({ kind: "authentication" });
});

describe("the overview", () => {
  test("of a standalone server", async () => {
    const overview = await readOverview(scripted({ system: SYSTEM, coreSizes: CORES }).send, "std", asItIs);
    expect(overview).toEqual({
      version: "10.1.0",
      uptime: "1d 2h 3m",
      startTime: new Date("2026-12-28T16:14:56.853Z"),
      maxConnections: 0,
      databaseSize: "2.07 KB",
      databaseSizeBytes: 2_117,
      tableCount: 2,
      indexCount: 0,
      metrics: [
        { id: "cores", label: "Cores", value: 2 },
        { id: "heap-used", label: "Heap used, this node", value: 100, unit: "bytes" },
        { id: "heap-max", label: "Heap limit, this node", value: 1_073_741_824, unit: "bytes" },
      ],
    });
    for (const text of hidden) expect(JSON.stringify(overview)).not.toContain(text);
  });

  test("of a SolrCloud", async () => {
    const { send } = scripted({
      system: SYSTEM,
      collections: { collections: ["a", "b"] },
      aliases: { aliases: { goods: "a" } },
      liveNodes: { cluster: { live_nodes: ["n1", "n2"] } },
      collectionSize: ({ name = "" }) => ({ [name]: size(0.5, 0.25) }),
    });
    const { databaseSizeBytes, tableCount, metrics } = await readOverview(send, "solrcloud", asItIs);
    expect({ databaseSizeBytes, tableCount }).toEqual({ databaseSizeBytes: 1_610_612_736, tableCount: 2 });
    expect(metrics?.slice(0, 3)).toEqual([
      { id: "collections", label: "Collections", value: 2 },
      { id: "aliases", label: "Aliases", value: 1 },
      { id: "live-nodes", label: "Live nodes", value: 2 },
    ]);
  });

  test("leaves out each figure that alone asks for a sign-in, and is refused where the server does", async () => {
    const signIn = (request: object) => refused(401, request as never);
    const collections = { collections: ["a"] };
    const some = scripted({ system: SYSTEM, collections, aliases: signIn, liveNodes: signIn, collectionSize: signIn });
    const overview = await readOverview(some.send, "solrcloud", asItIs);
    expect(overview).toMatchObject({ version: "10.1.0", tableCount: 1, databaseSize: "N/A" });
    expect(overview.metrics?.map(({ id }) => id)).toEqual(["collections", "heap-used", "heap-max"]);
    const none = scripted({ system: signIn, collections: signIn, aliases: signIn, liveNodes: signIn });
    await expect(readOverview(none.send, "solrcloud", asItIs)).rejects.toMatchObject({ kind: "authentication" });
  });

  test("leaves out what this user may not read, and what is too much to add up", async () => {
    for (const mode of ["std", "solrcloud", "unknown"] as const) {
      const none = scripted(
        Object.fromEntries(
          ["system", "coreSizes", "collections", "aliases", "liveNodes"].map((route) => [route, denied]),
        ),
      );
      // oxlint-disable-next-line no-await-in-loop -- one mode at a time, so a failure names it.
      expect(await readOverview(none.send, mode, asItIs)).toEqual({
        version: "N/A",
        uptime: "N/A",
        maxConnections: 0,
        databaseSize: "N/A",
        tableCount: 0,
        indexCount: 0,
        metrics: [],
      });
    }
    const collections = Array.from({ length: 101 }, (_, at) => `c${at}`);
    const many = scripted({ system: SYSTEM, collections: { collections }, aliases: { aliases: {} }, liveNodes: {} });
    const overview = await readOverview(many.send, "solrcloud", asItIs);
    expect(overview).toMatchObject({ tableCount: 101, databaseSize: "N/A" });
    expect(many.requests).toHaveLength(4);
  });
});

describe("the tables", () => {
  test("of a standalone server are one request", async () => {
    const { send, requests } = scripted({ coreSizes: CORES });
    expect(await readTables(send, "std")).toEqual([
      {
        schemaName: "",
        tableName: "a",
        rowCount: 0,
        deadRowCount: 0,
        tableSizeBytes: 69,
        tableSize: "69 B",
        totalSizeBytes: 69,
        totalSize: "69 B",
      },
      {
        schemaName: "",
        tableName: "b",
        rowCount: 5,
        deadRowCount: 1,
        tableSizeBytes: 2_048,
        tableSize: "2 KB",
        totalSizeBytes: 2_048,
        totalSize: "2 KB",
      },
    ]);
    expect(requests).toHaveLength(1);
  });

  test("of a SolrCloud are the leaders' sizes and a count of each, the first hundred", async () => {
    const collections = Array.from({ length: 101 }, (_, at) => `c${String(at).padStart(3, "0")}`);
    const { send, requests } = scripted({
      collections: { collections },
      aliases: { aliases: {} },
      collectionSize: ({ name = "" }) => ({ [name]: size(0.5, 0.5) }),
      select: count(7),
    });
    const tables = await readTables(send, "solrcloud");
    expect(tables).toHaveLength(100);
    expect(tables[0]).toMatchObject({ tableName: "c000", rowCount: 7, totalSizeBytes: 1_073_741_824 });
    expect(requests.find(({ route }) => route === "select")?.body).toBe('{"query":"*:*","limit":0}');
  });

  test("leave out the size of a collection whose name an alias has, since the alias is what is counted", async () => {
    const { send, requests } = scripted({
      collections: { collections: ["a", "b"] },
      aliases: { aliases: { b: "a" } },
      collectionSize: ({ name = "" }) => ({ [name]: size(1) }),
      select: count(2),
    });
    const [a, b] = await readTables(send, "solrcloud");
    expect(a).toMatchObject({ tableName: "a", rowCount: 2, totalSize: "1 GB" });
    expect(b).toEqual({ schemaName: "", tableName: "b", rowCount: 2, totalSize: "N/A", totalSizeBytes: 0 });
    expect(requests.filter(({ route }) => route === "collectionSize").map(({ name }) => name)).toEqual(["a"]);
  });

  test("leave out a figure that is not whole, and a collection this user may not search", async () => {
    const { send } = scripted({
      collections: { collections: ["down", "gone", "half", "not named", "partial", "theirs"] },
      aliases: { aliases: {} },
      collectionSize: ({ name = "" }) => ({ [name]: name === "half" ? size(0.5, undefined) : size(1) }),
      select: (request) => {
        if (request.name === "down") return refused(503, request, "no servers hosting shard: 10.0.0.5");
        if (request.name === "gone") return refused(404, request);
        if (request.name === "theirs") return refused(403, request);
        if (request.name === "partial") return { responseHeader: { partialResults: true }, ...count(1) };
        return count(2);
      },
    });
    const unknown = { totalSize: "N/A", totalSizeBytes: 0 };
    const whole = {
      tableSizeBytes: 1_073_741_824,
      tableSize: "1 GB",
      totalSizeBytes: 1_073_741_824,
      totalSize: "1 GB",
    };
    expect(await readTables(send, "solrcloud")).toEqual([
      { schemaName: "", tableName: "down", ...whole },
      { schemaName: "", tableName: "half", rowCount: 2, ...unknown },
      { schemaName: "", tableName: "partial", ...whole },
    ]);
  });

  test.each([403, 401])("have no size where the aliases cannot be listed, for %d", async (status) => {
    const { send } = scripted({
      collections: { collections: ["a", "b"] },
      aliases: (request) => refused(status, request),
      collectionSize: ({ name = "" }) => ({ [name]: size(1) }),
      select: count(2),
    });
    const row = { schemaName: "", rowCount: 2, totalSize: "N/A", totalSizeBytes: 0 };
    expect(await readTables(send, "solrcloud")).toEqual([
      { ...row, tableName: "a" },
      { ...row, tableName: "b" },
    ]);
  });

  test("are refused where the aliases fail in another way", async () => {
    const { send } = scripted({
      collections: { collections: ["a"] },
      aliases: (request) => refused(500, request, "broken"),
      select: count(2),
    });
    await expect(readTables(send, "solrcloud")).rejects.toThrow("broken");
  });

  test("keep a row whose size alone asks for a sign-in", async () => {
    const { send } = scripted({
      collections: { collections: ["a"] },
      aliases: { aliases: {} },
      collectionSize: (request) => refused(401, request),
      select: count(2),
    });
    expect(await readTables(send, "solrcloud")).toMatchObject([{ tableName: "a", rowCount: 2, totalSize: "N/A" }]);
  });

  test("are refused where every one is", async () => {
    const { send } = scripted({
      collections: { collections: ["a", "b"] },
      aliases: { aliases: {} },
      collectionSize: denied,
      select: denied,
    });
    await expect(readTables(send, "solrcloud")).rejects.toMatchObject({ kind: "permission" });
    await expect(readTables(send, "unknown")).rejects.toMatchObject({ kind: "permission" });
  });
});
