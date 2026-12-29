/** What an open asks, which is not a statement, and what it makes of each answer. */
import { describe, expect, test } from "bun:test";
import { openWarehouse, readWarehouseState } from "../../src/opening";
import { TOKEN, WAREHOUSE_ID } from "../helpers/credentials";
import { WAREHOUSE } from "../helpers/fake-databricks";
import { refused, scripted } from "../helpers/scripted";

const open = async (replies: Parameters<typeof scripted>[0]) => {
  const { send, requests } = scripted(replies);
  const answer = await openWarehouse(send, WAREHOUSE_ID, [TOKEN]).then(
    (state) => ({ state }),
    (error: Error) => ({ error }),
  );
  return { ...answer, asked: requests.map(({ operation }) => operation) } as {
    readonly state?: Awaited<ReturnType<typeof openWarehouse>>;
    readonly error?: Error & { readonly kind: string };
    readonly asked: readonly string[];
  };
};

test("the warehouse as Databricks describes it", async () => {
  expect(await open({ warehouse: WAREHOUSE })).toEqual({
    state: {
      name: "example warehouse",
      state: "RUNNING",
      size: "2X-Small",
      type: "PRO",
      serverless: true,
      clusters: 1,
      autoStopMinutes: 10,
      channel: "CHANNEL_NAME_CURRENT",
      version: "2026.35",
    },
    asked: ["warehouse"],
  });
});

test("what an answer leaves out, or says in another form, is not known", async () => {
  const { state } = await open({
    warehouse: { id: "x", name: 1, auto_stop_mins: -1, num_clusters: "2", channel: null },
  });
  expect(state).toEqual({
    name: undefined,
    state: undefined,
    size: undefined,
    type: undefined,
    serverless: false,
    clusters: undefined,
    autoStopMinutes: undefined,
    channel: undefined,
    version: undefined,
  });
});

test("a name that holds the token is withheld", async () => {
  const { state } = await open({ warehouse: { ...WAREHOUSE, name: `x ${TOKEN}` } });
  expect(state?.name).toContain("withheld");
});

test("an answer that is not of a warehouse", async () => {
  expect((await open({ warehouse: { warehouses: [] } })).error?.message).toContain("not Databricks' own");
});

describe("a refusal", () => {
  test("of the token opens nothing", async () => {
    const { error, asked } = await open({ warehouse: refused(401, "warehouse") });
    expect(error?.kind).toBe("authentication");
    expect(asked).toEqual(["warehouse"]);
  });

  test("of the warehouse alone opens the session, once the token was taken for something", async () => {
    const { state, error, asked } = await open({ warehouse: refused(403, "warehouse"), catalogs: { catalogs: [] } });
    expect([state, error]).toEqual([undefined, undefined]);
    expect(asked).toEqual(["warehouse", "catalogs"]);
  });

  test("of both says what the token needs", async () => {
    const { error } = await open({ warehouse: refused(403, "warehouse"), catalogs: refused(403, "catalogs") });
    expect(error?.kind).toBe("permission");
    expect(error?.message).toBe(
      "This token may read neither the warehouse nor Unity Catalog. It needs the scopes sql and unity-catalog.",
    );
  });

  test("another failure of the second question is that failure", async () => {
    const { error } = await open({ warehouse: refused(403, "warehouse"), catalogs: refused(401, "catalogs") });
    expect(error?.kind).toBe("authentication");
  });

  test("a warehouse that is not there", async () => {
    const { error } = await open({ warehouse: refused(404, "warehouse") });
    expect(error?.kind).toBe("config");
    expect(error?.message).toBe(
      "This workspace has no SQL warehouse with this ID, or the principal may not see it (CAN USE).",
    );
  });

  test.each(["DELETED", "DELETING"])("a warehouse that is %s", async (state) => {
    expect((await open({ warehouse: { ...WAREHOUSE, state } })).error?.message).toBe(
      "This SQL warehouse is being deleted.",
    );
  });
});

test("a later read asks for the warehouse alone, and one it may not read stays unknown", async () => {
  const { send, requests } = scripted({ warehouse: refused(403, "warehouse") });
  expect(await readWarehouseState(send, WAREHOUSE_ID, [])).toBeUndefined();
  expect(requests).toHaveLength(1);
});
