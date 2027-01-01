/** Health and the panels: what each figure is read from, and what is left out where the key may not read it. */
import { describe, expect, test } from "bun:test";
import { readHealth, readOverview, readTables } from "../../src/monitoring";
import type { RouteName } from "../../src/routes";
import { capturedSend, VERSIONS } from "../helpers/captures";
import { NOT_ALLOWED, refused, scripted } from "../helpers/scripted";

const shows = (text: string) => text;
const metricsOf = ({ metrics = [] }: Awaited<ReturnType<typeof readOverview>>) =>
  Object.fromEntries(metrics.map(({ id, value, detail }) => [id, detail === undefined ? value : `${value} ${detail}`]));

describe.each(VERSIONS)("the captured answers of %s", (version) => {
  test("the health names the version, and nothing it does not know", async () => {
    const health = await readHealth(capturedSend(version).send, shows);
    expect(health).toMatchObject({ description: `Typesense ${version}`, databaseSize: "N/A", activeSessions: [] });
  });

  test("the overview is what the key may read", async () => {
    const overview = await readOverview(capturedSend(version).send, shows);
    expect(overview).toMatchObject({ version, tableCount: 10, uptime: "N/A" });
    const { memory, "system-memory": machine, disk, collections, documents, searches } = metricsOf(overview);
    expect({ memory, machine, disk, collections, documents }).toEqual({
      memory: 90_000_000,
      machine: "8000000000 of 14.9 GB",
      disk: "200000000000 of 465.66 GB",
      collections: 10,
      documents: 5_325,
    });
    expect(searches).toBeNumber();
  });

  test("the tables are the collections with the most documents", async () => {
    const tables = await readTables(capturedSend(version).send);
    expect(tables.slice(0, 2).map(({ tableName, rowCount }) => [tableName, rowCount])).toEqual([
      ["orders", 5_000],
      ["vectors", 300],
    ]);
  });
});

describe("a key that may not read everything", () => {
  const ROUTES: readonly RouteName[] = ["debug", "collections", "metrics", "stats"];

  test("sees the other figures, and none as 0", async () => {
    const seen = async (route: RouteName) => {
      const { send } = capturedSend("30.2", (each) => each.route === route);
      return Object.keys(metricsOf(await readOverview(send, shows)));
    };
    expect(await seen("collections")).not.toContain("documents");
    expect(await seen("metrics")).not.toContain("memory");
    expect(await seen("stats")).not.toContain("searches");
    const { send } = capturedSend("30.2", ({ route }) => route === "debug");
    expect((await readOverview(send, shows)).version).toBe("N/A");
    expect((await readHealth(send, shows)).description).toBe("Typesense");
  });

  test("nor anything is told that", async () => {
    const { send } = scripted(Object.fromEntries(ROUTES.map((route) => [route, NOT_ALLOWED({ route })])));
    await expect(readOverview(send, shows)).rejects.toMatchObject({
      kind: "permission",
      message: "This key may not read the server's version, collections, memory or load.",
    });
  });

  test("another failure ends the panel", async () => {
    for (const route of ROUTES) {
      const { send } = scripted({
        debug: { version: "30.2" },
        collections: [],
        metrics: {},
        stats: {},
        [route]: refused(500, "broken", { route }),
      });
      // oxlint-disable-next-line no-await-in-loop -- one request at a time.
      await expect(readOverview(send, shows)).rejects.toThrow("broken.");
    }
  });
});

test("a follower of a cluster says so, and a node that is not ready fails the health", async () => {
  const { send } = scripted({ health: { ok: true }, debug: { state: 4, version: "30.2" } });
  expect((await readHealth(send, shows)).description).toBe("Typesense 30.2, a follower of its cluster");
  const down = scripted({ health: refused(503, "", { route: "health" }) });
  await expect(readHealth(down.send, shows)).rejects.toThrow("This node is not ready");
  expect(down.routes()).toEqual(["health"]);
});

test("at most 100 collections are tabled, and one without its number is last", async () => {
  const collections = Array.from({ length: 150 }, (_, at) => ({
    name: `c${at}`,
    ...(at === 149 ? {} : { num_documents: at }),
  }));
  const tables = await readTables(scripted({ collections }).send);
  expect(tables).toHaveLength(100);
  expect(tables[0]).toMatchObject({ tableName: "c148", rowCount: 148 });
  const [few] = await readTables(scripted({ collections: [{ name: "x" }] }).send);
  expect(few).not.toHaveProperty("rowCount");
});
