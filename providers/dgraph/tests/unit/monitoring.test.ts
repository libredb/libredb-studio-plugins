/** Health, the panels and the cautions, and what each leaves out where a user may not read it. */
import { describe, expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { DgraphError, notDgraph } from "../../src/errors";
import { type Ask, readHealth, readOverview, readTables } from "../../src/monitoring";
import { reading, SCHEMA } from "../helpers/store";

const METRICS = `# HELP dgraph_memory_inuse_bytes Amount of memory in use
# TYPE dgraph_memory_inuse_bytes gauge
dgraph_memory_inuse_bytes 1.05e+08
dgraph_memory_inuse_bytes_more 7
dgraph_pending_queries_total{method="",status=""} 3
dgraph_disk_free_bytes{dir="postings_fs"} 1.073741824e+09
dgraph_disk_free_bytes{dir="wal_fs"} 5
dgraph_disk_total_bytes{dir="postings_fs"} 2.147483648e+09
`;
const HEALTH = [{ instance: "alpha", version: "v25.5.2", uptime: 90_061 }];
const REFUSED = new DgraphError("permission", "no");
const readsOf = (answers: Partial<Record<Parameters<Ask>[0], unknown>>, schema: unknown = SCHEMA) => ({
  read: reading(schema).read,
  ask: async (route: Parameters<Ask>[0]): Promise<unknown> => {
    const said = answers[route];
    if (said instanceof Error) throw said;
    return said;
  },
  filtered: (text: string) => text.replace("s3cret", "(withheld)"),
});

describe("health", () => {
  test("is the round trip of a question, and the version", async () => {
    const { description, roundTripMs } = await readHealth(readsOf({ health: HEALTH }));
    expect(description).toBe("Dgraph v25.5.2");
    expect(roundTripMs).toBeGreaterThanOrEqual(0);
  });

  test("has no version where the server or a proxy does not tell it", async () => {
    for (const health of [REFUSED, notDgraph({ isWithheld: true }), [], [{ version: 5 }]]) {
      // oxlint-disable-next-line no-await-in-loop -- one after another, so a failure names its answer.
      expect((await readHealth(readsOf({ health }))).description).toBe("Dgraph");
    }
    await expect(readHealth(readsOf({ health: new DgraphError("connection", "gone") }))).rejects.toThrow("gone");
  });
});

test("a version passes the filter of what the server says, whole", async () => {
  const version = `v25.5.2 ${"x".repeat(53)}s3cret`;
  const reads = readsOf({ health: [{ version }] });
  const told = JSON.stringify([await readHealth(reads), await readOverview(reads), await checkCautions(reads)]);
  expect(told).toContain("v25.5.2 xxx");
  expect(told).not.toContain("s3c");
});

describe("the overview", () => {
  test("has the figures of the server, without the names of its own", async () => {
    const overview = await readOverview(readsOf({ health: HEALTH, metrics: METRICS }));
    expect(overview).toMatchObject({ version: "v25.5.2", uptime: "1d 1h", tableCount: 2 });
    expect(overview.metrics?.map(({ id, value, detail }) => [id, value, detail])).toEqual([
      ["types", 2, undefined],
      ["predicates", 8, undefined],
      ["memory", 105_000_000, undefined],
      ["pending", 3, undefined],
      ["disk-free", 1_073_741_824, "of 2 GB"],
    ]);
  });

  test("asks for the queries at work while it has none there itself", async () => {
    const { read, ask, filtered } = readsOf({ health: HEALTH, metrics: METRICS });
    let atWork = 0;
    let found: number | undefined;
    const counted = async <T>(work: Promise<T>): Promise<T> => {
      atWork += 1;
      await Bun.sleep(1);
      atWork -= 1;
      return work;
    };
    const overview = await readOverview({
      read: (text) => counted(read(text)),
      ask: async (route) => {
        if (route === "metrics") found = atWork;
        return ask(route);
      },
      filtered,
    });
    expect(found).toBe(0);
    expect(overview.metrics?.find(({ id }) => id === "pending")?.label).toBe("Queries at work");
  });

  test("leaves out what is refused or not there", async () => {
    const overview = await readOverview(readsOf({ health: REFUSED, metrics: REFUSED }));
    expect(overview).toMatchObject({ version: "N/A", uptime: "N/A" });
    expect(overview.metrics?.map(({ id }) => id)).toEqual(["types", "predicates"]);
    const early = await readOverview(readsOf({ health: HEALTH, metrics: "dgraph_memory_inuse_bytes NaN\n" }));
    expect(early.metrics).toHaveLength(2);
  });

  test.each([
    [0, "0s"],
    [59, "59s"],
    [60, "1m 0s"],
    [7_260, "2h 1m"],
  ])("an uptime of %d seconds is %s", async (uptime, shown) => {
    const health = [{ version: "v25.5.2", uptime }];
    expect((await readOverview(readsOf({ health, metrics: "" }))).uptime).toBe(shown);
  });
});

describe("the sizes of the predicates", () => {
  const stateOf = (...groups: Record<string, unknown>[]) => ({
    groups: Object.fromEntries(
      groups.map((sizes, at) => [
        String(at + 1),
        { tablets: Object.fromEntries(Object.entries(sizes).map(([name, onDiskBytes]) => [name, { onDiskBytes }])) },
      ]),
    ),
  });
  const sizes = async (state: unknown, namespace = 0) =>
    (await readTables(readsOf({ state }), namespace)).map(({ tableName, totalSizeBytes }) => [
      tableName,
      totalSizeBytes,
    ]);

  test("are those of the namespace, the largest first, from every group", async () => {
    const state = stateOf({ "0-dgraph.type": "20", "0-name": "5", "1-name": "90", "0-none": "0" }, { "0-5-x": "70" });
    expect(await sizes(state)).toEqual([
      ["5-x", 70],
      ["dgraph.type", 20],
      ["name", 5],
    ]);
    expect(await sizes(state, 1)).toEqual([["name", 90]]);
  });

  test("are without a number for the guardian of another namespace", async () => {
    expect(await sizes(stateOf({ "dgraph.type": "2", "5-x": "7" }), 3)).toEqual([
      ["5-x", 7],
      ["dgraph.type", 2],
    ]);
  });

  test("are at most 100, and shown as a size", async () => {
    const many = Object.fromEntries(Array.from({ length: 120 }, (_, at) => [`p${at}`, String(2_048 + at)]));
    const tables = await readTables(readsOf({ state: stateOf(many) }), 0);
    expect(tables).toHaveLength(100);
    expect(tables[0]).toMatchObject({ schemaName: "", tableName: "p119", totalSize: "2.12 KB" });
    expect(tables[0]).not.toHaveProperty("rowCount");
  });

  test("that nobody measured yet say so, and never 0", async () => {
    await expect(sizes(stateOf({ "0-name": "0", "0-dgraph.type": "x" }))).rejects.toThrow(
      "Dgraph has measured no size yet.",
    );
  });

  test("are for a guardian alone", async () => {
    await expect(sizes(REFUSED)).rejects.toThrow(
      "Only a guardian of the cluster may read the sizes of the predicates.",
    );
    await expect(sizes({})).rejects.toThrow("The answer is not one of Dgraph.");
  });
});

describe("the cautions of Test Connection", () => {
  const idsOf = async (version: string | undefined, schema: unknown = SCHEMA) =>
    (await checkCautions(readsOf({ health: version === undefined ? REFUSED : [{ version }] }, schema))).map(
      ({ id }) => id,
    );

  test("are none for a version that was tried and a store with something in it", async () => {
    expect(await idsOf("v24.1.9")).toEqual([]);
    expect(await idsOf("v25.5.2")).toEqual([]);
  });

  test("name another version, one that is not told, and a store with nothing to read", async () => {
    expect(await idsOf("v23.1.1")).toEqual(["version-not-tested"]);
    expect(await idsOf("v26.0.0")).toEqual(["version-not-tested"]);
    expect(await idsOf("dev")).toEqual(["version-not-tested"]);
    expect(await idsOf(undefined)).toEqual(["version-unknown"]);
    expect(await idsOf("v25.5.2", {})).toEqual(["nothing-to-read"]);
    const own = { schema: [{ predicate: "dgraph.type", type: "string" }] };
    expect(await idsOf("v25.5.2", own)).toEqual(["nothing-to-read"]);
  });
});
