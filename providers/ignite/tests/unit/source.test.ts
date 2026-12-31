/** What the server holds of a table or a view, over what each engine of each version answered. */
import { describe, expect, test } from "bun:test";
import { ConnectionLostError } from "../../src/errors";
import { readSource } from "../../src/source";
import { capturedRead, SERVERS } from "../helpers/captures";

type Shown = { readonly id: string; readonly text?: string; readonly language?: string; readonly unavailable?: string };
const partsOf = async (...args: Parameters<typeof readSource>): Promise<readonly Shown[]> =>
  (await readSource(...args)).parts as readonly Shown[];

describe.each(SERVERS)("a source of %s", (server) => {
  const read = capturedRead(server);

  test("of a table is its state with its cache, and its columns and indexes", async () => {
    const [state, structure] = await partsOf(read, ["PUBLIC", "CITY"], "table");
    expect([state!.id, state!.language, structure!.id]).toEqual(["state", "json", "structure"]);
    expect(JSON.parse(state!.text!)).toMatchObject({
      TABLE_NAME: "CITY",
      CACHE_NAME: "city_cache",
      AFFINITY_KEY_COLUMN: "ID",
      cache: { CACHE_MODE: "PARTITIONED", ATOMICITY_MODE: "ATOMIC", BACKUPS: 1 },
    });
    expect(JSON.parse(structure!.text!)).toMatchObject({ columns: { length: 16 } });
  });

  test("of a view is its query, or the sentence on one of the server's own", async () => {
    const [own] = await partsOf(read, ["SYS", "NODES"], "view");
    expect(JSON.parse(own!.text!)).toEqual({ NAME: "NODES", SCHEMA: "SYS", DESCRIPTION: "Cluster nodes" });
    const [view] = await partsOf(read, ["PUBLIC", "CITIES"], "view");
    if (server.startsWith("2.18"))
      expect(view).toMatchObject({ language: "sql", text: expect.stringContaining("CITY") });
    else expect(view!.unavailable).toBe("The server's own views no longer hold it: refresh the tree.");
  });

  test("of a table that is gone says so in each part", async () => {
    const parts = await partsOf(read, ["PUBLIC", "NOWHERE"], "table");
    expect(parts.map(({ unavailable }) => unavailable)).toEqual([
      "The server's own views no longer hold it: refresh the tree.",
      expect.stringContaining("The table NOWHERE does not exist") as never,
    ]);
  });
});

test("a long text is cut and says so, and a cache tells no more than how it was set up", async () => {
  const query = "x".repeat(2_000_000);
  const view = async () => ({ columns: ["NAME", "SQL"], rows: [["V", query]] });
  const [cut] = (await readSource(view, ["A", "V"], "view")).parts as unknown as [{ text: string; truncated?: object }];
  expect(cut.text.length).toBeLessThan(query.length);
  expect(cut.truncated).toBeDefined();
  const table = async () => ({ columns: ["CACHE_MODE", "CACHE_LOADER_FACTORY"], rows: [["REPLICATED", "a.b.C@7"]] });
  const [state] = await partsOf(table, ["A", "T"], "table");
  expect(JSON.parse(state!.text!).cache).toEqual({ CACHE_MODE: "REPLICATED" });
});

test("a connection that broke is no part that cannot be read", async () => {
  const lost = new ConnectionLostError();
  expect(await readSource(() => Promise.reject(lost), ["A", "B"], "table").catch((error: unknown) => error)).toBe(lost);
});
