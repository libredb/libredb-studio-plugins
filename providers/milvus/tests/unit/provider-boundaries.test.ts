/**
 * What the Milvus record holds across its surfaces, served as Studio's host reaches it, over the fake client: nothing
 * but Load loads a collection; each surface calls only the client methods its own slice names; two databases are
 * served by one session at once; a call ends at its deadline and at the session's close; a console run and a preview
 * share the session's four permits; a running request is cancelled by its run id; and a Load that is watching when the
 * session closes frees the lock.
 */
import { describe, expect, test } from "bun:test";
import { QueryCancelledError, TimeoutError } from "../../src/errors";
import type { MilvusWire } from "../../src/provider";
import * as realWire from "../../src/wire";
import {
  createFakeMilvusClient,
  DOCS_INT64,
  DOCS_INT64_INDEX,
  type FakeCatalog,
  type FakeMilvusClient,
  plainCollection,
  SYSTEM_INFO,
  settle,
  wireIndex,
} from "../helpers/catalog-client";
import { callContext, refusalOf, rejection, type ServedProvider, served, servedProvider } from "../helpers/served";

const CATALOG: FakeCatalog = {
  databases: {
    default: [
      { describe: DOCS_INT64, indexes: [DOCS_INT64_INDEX], rowCount: "2000" },
      {
        describe: plainCollection("unloaded_big"),
        indexes: [wireIndex("vec", "IVF_FLAT", "L2")],
        loadState: "LoadStateNotLoad",
      },
    ],
    probe_db: [{ describe: plainCollection("notes", "probe_db"), indexes: [wireIndex("vec", "FLAT", "L2")] }],
  },
  metrics: SYSTEM_INFO,
};

/** A connected session over a fresh fake for every open, its call log starting empty. */
async function connected(catalog: FakeCatalog = CATALOG, queryTimeout = 5_000) {
  const clients: FakeMilvusClient[] = [];
  const wire: MilvusWire = {
    ...realWire,
    createGrpcMilvusClient: async () => {
      const client = createFakeMilvusClient(catalog);
      clients.push(client);
      return client;
    },
  };
  const provider = servedProvider({ queryTimeout }, served({ loadWire: async () => wire }));
  await provider.connect();
  clients[0].calls.length = 0;
  return { provider, client: clients[0], clients };
}

const methodsOf = (client: FakeMilvusClient) => client.calls.map((call) => call.method);
const failure = (pending: Promise<unknown>): Promise<Error> => rejection(pending) as Promise<Error>;

/** Every surface but running a Load or a Release, each as one call a test can name. */
const SURFACES: ReadonlyArray<readonly [string, (provider: ServedProvider) => Promise<unknown>, readonly string[]]> = [
  ["listContainers", (p) => p.listContainers(), ["listDatabases"]],
  ["countObjects", (p) => p.countObjects(["default"]), ["showCollections"]],
  ["listObjects", (p) => p.listObjects(["default"], "collection"), ["showCollections"]],
  [
    "describeObject",
    (p) => p.describeObject(["default", "unloaded_big"], "collection"),
    ["describeCollection", "describeIndex"],
  ],
  [
    "describeObjects",
    (p) => p.describeObjects(["default"], "collection"),
    ["showCollections", "batchDescribeCollection"],
  ],
  [
    "readObjectSource",
    (p) => p.readObjectSource(["default", "unloaded_big"], "collection"),
    ["describeCollection", "describeIndex", "getLoadState", "getCollectionStatistics", "showPartitions", "listAliases"],
  ],
  ["getHealth", (p) => p.getHealth(), ["checkHealth"]],
  ["getOverview", (p) => p.getOverview(), ["showCollections", "describeIndex"]],
  ["getTableStats", (p) => p.getTableStats(), ["showCollections", "getCollectionStatistics"]],
  ["getIndexStats", (p) => p.getIndexStats(), ["showCollections", "describeIndex"]],
  [
    "previewMaintenance(load)",
    (p) => p.previewMaintenance("load", ["default", "unloaded_big"]),
    ["describeCollection", "getLoadState", "getCollectionStatistics", "describeIndex", "getMetricsSystemInfo"],
  ],
  [
    "previewMaintenance(release)",
    (p) => p.previewMaintenance("release", ["default", "unloaded_big"]),
    ["describeCollection", "getLoadState"],
  ],
];

describe("each surface calls only what its own slice names", () => {
  test.each(SURFACES)("%s", async (_name, run, allowed) => {
    const { provider, client } = await connected();
    await run(provider);
    expect([...new Set(methodsOf(client))].sort()).toEqual([...allowed].sort());
  });

  test("only Load and Release reach loadCollection and releaseCollection", async () => {
    const { provider, client } = await connected();
    await provider.runMaintenance("load", "docs_int64", "default");
    expect([...new Set(methodsOf(client))].sort()).toEqual(["getLoadState", "getLoadingProgress", "loadCollection"]);
    client.calls.length = 0;
    await provider.runMaintenance("release", "docs_int64", "default");
    expect(methodsOf(client)).toEqual(["releaseCollection"]);
  });
});

describe("nothing loads a collection implicitly", () => {
  test("a session over an unloaded collection, every read surface in turn, sends no load and no load-progress read", async () => {
    const { provider, client } = await connected();
    for (const [, run] of SURFACES) {
      // oxlint-disable-next-line no-await-in-loop -- the surfaces in the order a user opens them.
      await run(provider);
    }
    const sent = new Set(methodsOf(client));
    for (const never of ["loadCollection", "releaseCollection", "getLoadingProgress"])
      expect(sent.has(never)).toBe(false);
    const source = await provider.readObjectSource(["default", "unloaded_big"], "collection");
    expect(JSON.parse((source.parts[1] as { text: string }).text).load).toBe("LoadStateNotLoad");
  });
});

describe("one database per call", () => {
  test("two surfaces for two databases in flight on one provider each reach their own", async () => {
    const { provider, client } = await connected();
    const [left, right] = await Promise.all([
      provider.listObjects(["default"], "collection"),
      provider.listObjects(["probe_db"], "collection"),
    ]);
    expect(left.map((object) => object.path[0])).toEqual(["default", "default"]);
    expect(right.map((object) => object.path)).toEqual([["probe_db", "notes"]]);
    expect(client.calls.map((call) => call.args?.[0]).sort()).toEqual(["default", "probe_db"]);
  });
});

describe("time", () => {
  test("a surface call ends at its deadline, the call's time when that is shorter than 10 seconds, and frees its permit", async () => {
    // 1.5 seconds left: D is 1 s, whose own timer ends the held listing.
    const { provider, client } = await connected(CATALOG, 1_500);
    const release = client.hold("showCollections");
    expect(await failure(provider.listObjects(["default"], "collection"))).toBeInstanceOf(TimeoutError);
    release();
    expect(await provider.listObjects(["default"], "collection")).toHaveLength(2);
    expect(client.inFlight()).toBe(0);
  });

  test("a call in flight when the connection closes ends as cancelled", async () => {
    const { provider, client } = await connected();
    client.hold("showCollections");
    const pending = failure(provider.listObjects(["default"], "collection"));
    await settle();
    await provider.disconnect();
    expect(await pending).toBeInstanceOf(QueryCancelledError);
  });
});

describe("a console run and a panel share the provider's four permits", () => {
  const QUERY = 'POST /v2/vectordb/entities/query\n{"collectionName": "docs_int64", "filter": "", "limit": 10}';

  test("with one request in flight, a Load preview has three of its four reads in flight until the request settles", async () => {
    const { provider, client } = await connected();
    const releaseQuery = client.hold("query");
    const run = provider.query(QUERY, "q-1759400000000-a1");
    await settle();
    expect(client.inFlight()).toBe(1);
    const releases = (
      ["describeIndex", "getCollectionStatistics", "getLoadState", "getMetricsSystemInfo"] as const
    ).map((method) => client.hold(method));
    const preview = provider.previewMaintenance("load", ["default", "docs_int64"]);
    await settle();
    expect(client.inFlight()).toBe(4);
    releaseQuery();
    await run;
    await settle();
    expect(client.inFlight()).toBe(4);
    for (const release of releases) release();
    await preview;
    expect(client.maxInFlight()).toBe(4);
  });

  test("cancelQuery stops a running request by its id, answers true once, and frees its permit", async () => {
    const { provider, client } = await connected();
    client.hold("query");
    const run = failure(provider.query(QUERY, "q-1759400000000-b2"));
    await settle();
    expect(await provider.cancelQuery("q-1759400000000-b2")).toBe(true);
    expect(await run).toBeInstanceOf(QueryCancelledError);
    expect(await provider.cancelQuery("q-1759400000000-b2")).toBe(false);
    expect(client.inFlight()).toBe(0);
    expect(await provider.listObjects(["probe_db"], "collection")).toHaveLength(1);
  });
});

describe("the load lock across the connection's life", () => {
  test("a Load that is watching when the connection closes stops with a sentence, and the next connection's Load is not blocked", async () => {
    const { provider, clients } = await connected({ ...CATALOG, progress: ["0"] });
    const watching = failure(provider.runMaintenance("load", "docs_int64", "default"));
    await settle();
    expect(clients[0].calls.map((call) => call.method)).toEqual([
      "getLoadState",
      "loadCollection",
      "getLoadingProgress",
    ]);
    await provider.disconnect();
    expect((await watching).message).toBe(
      "Studio stopped watching the load because the connection closed; Milvus continues the load on the server.",
    );
    await provider.connect();
    clients[1].on("getLoadingProgress", () => ({
      status: { code: 0, error_code: "Success" },
      progress: "100",
      refresh_progress: "100",
    }));
    const again = await provider.runMaintenance("load", "docs_int64", "default");
    expect(again.message).toStartWith("Loaded:");
  });

  test("two Loads on one provider send their LoadCollection one after the other", async () => {
    const { provider, client } = await connected();
    const release = client.hold("loadCollection");
    const first = provider.runMaintenance("load", "docs_int64", "default");
    const second = provider.runMaintenance("load", "unloaded_big", "default");
    await settle();
    expect(methodsOf(client).filter((method) => method === "loadCollection")).toHaveLength(1);
    release();
    await Promise.all([first, second]);
    expect(methodsOf(client).filter((method) => method === "loadCollection")).toHaveLength(2);
  });
});

/** The registry's two refusals, as the page shows them. */
const RUN_ID_SHAPE = 'queryId must be 1 to 128 characters of letters, digits, "_" and "-"';
const RUN_ID_IN_USE =
  "A run with this queryId is already running or waiting on this connection. Start the next run with a new queryId.";

describe("a request refused before it is sent is told so (#220)", () => {
  const READ = `POST /v2/vectordb/entities/query\n${JSON.stringify({ collectionName: "docs_int64", filter: "", limit: 1 })}`;

  async function refused(provider: ServedProvider, statement: string, runId: string) {
    const request = { statement, page: { unlimited: true }, runId } as const;
    return refusalOf(
      await rejection(provider.record.console.execute(provider.opened().handle, request, callContext())),
    );
  }

  test("a malformed run id, and one already running", async () => {
    const { provider, client } = await connected();
    expect(await refused(provider, READ, "has space")).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message: RUN_ID_SHAPE,
    });
    expect(client.calls).toEqual([]);
    const release = client.hold("query");
    const running = provider.query(READ, "q-dup");
    await settle();
    expect(methodsOf(client)).toContain("query");
    const sent = client.calls.length;
    expect(await refused(provider, READ, "q-dup")).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message: RUN_ID_IN_USE,
    });
    expect(client.calls).toHaveLength(sent);
    release();
    await running;
  });

  test("a request the grammar refuses, and one the collection's schema refuses after Studio's own read", async () => {
    const { provider, client } = await connected();
    const grammar = await refused(provider, READ.replace('"filter"', '"fliter"'), "q-1");
    expect(grammar).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    expect(client.calls).toEqual([]);
    const schema = await refused(
      provider,
      `POST /v2/vectordb/entities/search\n${JSON.stringify({ collectionName: "docs_int64", annsField: "none", data: [[1]] })}`,
      "q-2",
    );
    expect(schema).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    expect(methodsOf(client)).toContain("describeCollection");
    expect(methodsOf(client)).not.toContain("search");
  });
});
