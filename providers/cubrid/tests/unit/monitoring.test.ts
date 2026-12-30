/** Health and the panels, from what two servers answered: what a user is not shown is absent, never zero. */
import { describe, expect, test } from "bun:test";
import type { MonitoringPanelAnswer, MonitoringPanelRequest } from "@libredb/provider-sdk/calls";
import { MAX_TABLES } from "../../src/monitoring";
import { catalogOf, CATALOGS, type Release } from "../helpers/catalog";
import { connected } from "../helpers/connected";
import { type Opened, refusalOf } from "../helpers/served";
import { errorOf, TYPE, type WireCell } from "../helpers/wire";

const RELEASES = Object.keys(CATALOGS) as Release[];
const panel = async <P extends MonitoringPanelRequest>(on: Opened, request: P) =>
  (await on.panel(request)) as Extract<MonitoringPanelAnswer, Record<P["panel"], unknown>>;

describe.each(RELEASES)("a member of DBA on %s", (release) => {
  test("sees sizes, connections and the rows of tables", async () => {
    const { on, unknown } = await catalogOf(release);
    expect(await on.health()).toMatchObject({
      activeConnections: 3,
      databaseSize: "128 MB",
      cacheHitRatio: "100.00%",
      description: "CUBRID 11.4.7.1995.1a2b3c4, database demodb",
    });
    expect((await panel(on, { panel: "overview" })).overview).toMatchObject({
      activeConnections: 3,
      databaseSizeBytes: 134_217_728,
      tableCount: 6,
      indexCount: 7,
    });
    const { tables } = await panel(on, { panel: "tables", schema: "SHOP" });
    // The three heaps of a partitioned table are taken together.
    expect(tables.map(({ tableName, rowCount, totalSizeBytes }) => [tableName, rowCount, totalSizeBytes])).toEqual([
      ["customer", 2, 16_384],
      ["odd na/me x", 0, 16_384],
      ["orders", 3, 16_384],
      ["part", 2, 49_152],
    ]);
    expect(unknown).toEqual([]);
  });

  test("sees the sessions of clients, with what each does", async () => {
    const { on } = await catalogOf(release);
    const { activeSessions } = await panel(on, { panel: "activeSessions", limit: 10 });
    expect(activeSessions.map(({ user, activity, query, terminable }) => [user, activity, query, terminable])).toEqual([
      ["DBA", "active", "", false],
      ["SHOP", "idle", "", false],
      ["DBA", "idle", "", false],
    ]);
    expect(activeSessions[0]?.durationMs).toBeWithin(1, 1_000);
    expect((await panel(on, { panel: "activeSessions", limit: 1 })).activeSessions).toHaveLength(1);
  });
});

test.each(RELEASES)("another user on %s is told what is not known, not zero", async (release) => {
  const { on } = await catalogOf(release, "clerk");
  const health = await on.health();
  expect([health.activeConnections, health.databaseSize, health.cacheHitRatio]).toEqual([undefined, "N/A", "N/A"]);
  const { overview } = await panel(on, { panel: "overview" });
  expect([overview.activeConnections, overview.databaseSizeBytes, overview.tableCount]).toEqual([
    undefined,
    undefined,
    1,
  ]);
  expect((await panel(on, { panel: "tables", schema: "SHOP" })).tables).toEqual([
    { schemaName: "SHOP", tableName: "customer", totalSize: "N/A", totalSizeBytes: 0 },
  ]);
  expect(await refusalOf(on.panel({ panel: "activeSessions", limit: 10 }))).toMatchObject({
    kind: "permission",
    message: "CUBRID shows its sessions to members of DBA only.",
  });
});

const HEADER = ["Volume_id", "Next_volume_id", "Purpose", "Io_page_size", "Sector_size_in_pages", "Num_total_sectors"];
const table = (names: readonly string[], rows: readonly (readonly WireCell[])[]) => ({
  columns: names.map((name, at) => ({
    name,
    type: typeof rows[0]?.[at] === "number" ? TYPE.integer : TYPE.varchar,
  })),
  rows,
});

test("the size leaves out the volumes of passing work", async () => {
  const volumes: Readonly<Record<string, readonly WireCell[]>> = {
    0: [0, 1, "Permanent data purpose", 16_384, 64, 2],
    1: [1, 5, "Temporary data purpose", 16_384, 64, 1_000],
    5: [5, -1, "Permanent data purpose", 16_384, 64, 1],
  };
  const { broker, on } = await connected((statement) => {
    const volume = /^SHOW VOLUME HEADER OF (\d+)/.exec(statement)?.[1];
    if (volume !== undefined) return table(HEADER, [volumes[volume] as readonly WireCell[]]);
    return statement.startsWith("SHOW") ? table(["Hit_rate"], []) : {};
  });
  const { overview } = await panel(on, { panel: "overview" });
  expect(overview.databaseSizeBytes).toBe(16_384 * 64 * 3);
  expect(broker.statements().filter((each) => each.startsWith("SHOW VOLUME"))).toHaveLength(3);
});

test("one table that is gone leaves the others, and no more than the bound are asked for", async () => {
  const { broker, on } = await connected(
    (statement) => {
      if (statement.startsWith("SHOW VOLUME")) return table(HEADER, [[0, -1, "Permanent", 4_096, 64, 1]]);
      if (statement.startsWith("SHOW PAGE")) return table(["Hit_rate"], [["99.5"]]);
      if (statement.includes("HEAP HEADER")) {
        return table(["Estimates_num_pages", "Estimates_num_recs"], [[2, 7]]);
      }
      return table(
        ["owner_name", "class_name", "partitioned"],
        [
          ["A", "gone", "NO"],
          ["A", 'st"ays', "NO"],
        ],
      );
    },
    {
      intercept: ({ text }) =>
        text.includes('"gone"') ? errorOf({ code: -493, message: "Unknown class gone" }) : undefined,
    },
  );
  const { tables } = await panel(on, { panel: "tables" });
  expect(tables).toEqual([
    { schemaName: "A", tableName: "gone", totalSize: "N/A", totalSizeBytes: 0 },
    { schemaName: "A", tableName: 'st"ays', rowCount: 7, totalSize: "8 KB", totalSizeBytes: 8_192 },
  ]);
  expect(broker.statements()).toContain('SHOW HEAP HEADER OF "A"."st""ays"');
  expect(broker.statements().some((each) => each.endsWith(` LIMIT ${MAX_TABLES}`))).toBe(true);
});
