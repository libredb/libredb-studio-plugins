/** What Test Connection says of a catalog that answers. */
import { describe, expect, test } from "bun:test";
import { error } from "../helpers/catalog-server";
import { TOKEN, WITH_OAUTH, WITH_TOKEN } from "../helpers/credentials";
import { SHOP, table } from "../helpers/metadata";
import { callContext, refusalOf } from "../helpers/served";
import { type Fixture, session } from "../helpers/session";

async function told(fixture: Fixture) {
  const one = await session({ connection: WITH_TOKEN, ...fixture });
  one.asked();
  const answer = await one.provider.testConnection?.check?.(one.handle, callContext());
  return { ids: answer?.cautions?.map(({ id }) => id), texts: JSON.stringify(answer), asked: one.asked() };
}

describe("the cautions", () => {
  test("are none for a catalog with a sign-in, a checked warehouse and no keys", async () => {
    const { ids, asked } = await told({ connection: { ...WITH_TOKEN, warehouse: "main" } });
    expect(ids).toEqual([]);
    expect(asked.filter((each) => each.includes("studio-warehouse-check"))).toHaveLength(1);
  });

  test("say that everyone may read a catalog without a sign-in", async () => {
    expect((await told({ connection: {} })).ids).toEqual(["no-sign-in"]);
  });

  test("say that a catalog takes any warehouse", async () => {
    const taken: Fixture["taken"] = ({ path }) =>
      path === "/v1/config" ? { body: { defaults: {}, overrides: { prefix: "lake" } } } : undefined;
    expect((await told({ connection: { ...WITH_TOKEN, warehouse: "main" }, taken })).ids).toEqual([
      "warehouse-not-checked",
    ]);
  });

  test("say that a catalog hands out storage keys, and never one of them", async () => {
    const keyed = { ...table(1), config: { "s3.secret-access-key": "planted-key" } };
    const world = { ...SHOP, empty: {}, shop: { tables: { orders: keyed } } };
    const { ids, texts, asked } = await told({ world });
    expect(ids).toEqual(["keys-sent"]);
    expect(texts).not.toContain("planted");
    expect(asked.filter((each) => each.includes("/tables/"))).toHaveLength(1);
  });

  test("pass over a namespace and a table whose names no address can hold", async () => {
    const keyed = { ...table(1), config: { "s3.secret-access-key": "planted-key" } };
    const world = { "..": {}, a: { tables: { "..": keyed } }, b: { tables: { orders: keyed } } };
    const taken: Fixture["taken"] = ({ path, query }) =>
      path.endsWith("/namespaces") && !query.has("parent")
        ? { body: { namespaces: [[""], [".."], ["a"], ["b"]] } }
        : undefined;
    expect((await told({ world, taken })).ids).toEqual(["keys-sent"]);
  });

  test("look for a table in ten namespaces at most", async () => {
    const world = Object.fromEntries(Array.from({ length: 20 }, (_, at) => [`n${at}`, {}]));
    expect((await told({ world })).asked.filter((each) => each.includes("/tables?"))).toHaveLength(10);
  });

  test("say that there is no namespace, or that the first level is shown alone", async () => {
    expect((await told({ world: {} })).ids).toEqual(["no-namespaces"]);
    const world = Object.fromEntries(Array.from({ length: 500 }, (_, at) => [`n${at}`, {}]));
    expect((await told({ world })).ids).toEqual(["nested-not-listed"]);
  });

  test("say that the sign-in may not list, where its token was given for it", async () => {
    const taken: Fixture["taken"] = ({ path }) =>
      path.endsWith("/namespaces") ? error(403, "ForbiddenException", "no") : undefined;
    const { ids } = await told({ connection: WITH_OAUTH, taken });
    expect(ids).toEqual(["not-listed"]);
    expect(await refusalOf(session({ connection: WITH_TOKEN, taken }))).toEqual({
      kind: "authentication",
      message:
        "The catalog refused this sign-in: it is wrong or has expired, or it may not list namespaces. In the last case set Namespace.",
    });
    expect(await refusalOf(session({ taken }))).toMatchObject({
      message: "The catalog asks for a sign-in. Choose one under Sign-in.",
    });
  });
});

test("a catalog that refused the list at the opening and does so again is up", async () => {
  const taken: Fixture["taken"] = ({ path }) =>
    path.endsWith("/namespaces") ? error(403, "ForbiddenException", "no") : undefined;
  const one = await session({ connection: WITH_OAUTH, taken });
  const health = () => one.provider.health?.(one.handle, callContext()) as Promise<object>;
  expect(await health()).toMatchObject({ description: "Iceberg REST catalog" });
  one.server.take = () => ({ status: 503, body: "" });
  expect(await refusalOf(health())).toMatchObject({ kind: "database" });
  const other = await session({
    connection: WITH_TOKEN,
    server: { accepts: (authorization) => authorization === `Bearer ${TOKEN}` },
  });
  other.server.accepts = () => false;
  expect(await refusalOf(other.provider.health?.(other.handle, callContext()))).toMatchObject({
    kind: "authentication",
  });
});

test("a warehouse that the list alone refuses is named", async () => {
  const taken: Fixture["taken"] = ({ path }) =>
    path.endsWith("/namespaces") ? error(404, "NoSuchNamespaceException", "no bucket") : undefined;
  expect(await refusalOf(session({ connection: { warehouse: "main" }, taken }))).toEqual({
    kind: "connection",
    message:
      "The catalog main does not exist, or this sign-in may not see it. Check Warehouse, and the branch in Path prefix.",
  });
  const missing = await refusalOf(session({ connection: { schema: "shop.nothing" } }));
  expect(missing.message).toBe("The namespace shop.nothing does not exist, or this sign-in may not see it.");
});
