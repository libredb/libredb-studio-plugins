/** The tree's kinds, and how one failure leaves the rest of it standing. */
import { describe, expect, test } from "bun:test";
import { type Answer, error, type Recorded } from "../helpers/catalog-server";
import { SHOP, table } from "../helpers/metadata";
import { callContext, refusalOf } from "../helpers/served";
import { session, type TestSession } from "../helpers/session";

const tree = (from: TestSession, request: object) =>
  from.provider.objects?.tree?.(from.handle, request as never, callContext()) as unknown as Promise<
    Record<string, unknown>
  >;
const counts = async (from: TestSession, container: string) =>
  (await tree(from, { action: "count", container: [container] })).counts;

const at =
  (end: string, answer: Answer) =>
  ({ path }: Recorded): Answer | undefined =>
    path.endsWith(end) ? answer : undefined;

describe("the counts", () => {
  test("say why a kind has none, beside the other's", async () => {
    const one = await session({ take: at("/views", error(404, "NotFoundException", "no")) });
    expect(await counts(one, "shop")).toEqual({
      table: { count: 2 },
      view: { unavailable: "This catalog does not list views." },
    });
    const other = await session({ server: { config: { endpoints: ["GET /v1/{prefix}/namespaces"] } } });
    other.asked();
    expect(await counts(other, "shop")).toMatchObject({ view: { unavailable: "This catalog does not list views." } });
    expect(other.asked()).toHaveLength(1);
  });

  test("ask for the namespace where both lists are empty, since it may be gone", async () => {
    const one = await session();
    expect(await counts(one, "logs")).toEqual({ table: { count: 0 }, view: { count: 0 } });
    one.server.take = ({ path }) =>
      /\/(?:tables|views)$/.test(path)
        ? { body: { identifiers: [] } }
        : error(404, "NoSuchNamespaceException", "it is gone");
    const gone = { unavailable: "The namespace logs does not exist, or this sign-in may not see it." };
    expect(await counts(one, "logs")).toEqual({ table: gone, view: gone });
    expect(await refusalOf(tree(one, { action: "list", container: ["logs"], kind: "table" }))).toMatchObject({
      kind: "query",
      message: gone.unavailable,
    });
  });

  test("fail where the catalog does", async () => {
    const one = await session({ take: () => ({ status: 503, body: "" }) });
    expect(await refusalOf(counts(one, "shop"))).toMatchObject({ kind: "database" });
  });

  test("count what the list shows, which has no name without a spelling", async () => {
    const tables = { good: table(1), "bad\u0007": table(1), "": table(1) };
    const one = await session({ world: { shop: { tables } } });
    expect(await counts(one, "shop")).toMatchObject({ table: { count: 1 } });
    const { rows, notices } = await one.run("list shop");
    expect(rows).toEqual([{ kind: "table", name: "shop.good" }]);
    expect(notices).toEqual(["2 more have names Studio cannot show."]);
  });
});

describe("many objects", () => {
  const many = (from: TestSession, limit?: number) =>
    tree(from, {
      action: "describeMany",
      container: ["shop"],
      kind: "table",
      ...(limit === undefined ? {} : { limit }),
    });

  test("are described without the one that fails", async () => {
    const one = await session({ take: at("/orders", error(500, "RuntimeException", "it broke")) });
    const { details, truncated } = await many(one);
    expect(details).toMatchObject([{ path: ["shop", "empty"] }]);
    expect(truncated).toEqual({
      limit: 100,
      reason:
        "1 of 2 are described: at most 100 are read at once, and one the catalog does not give to this sign-in, or fails to read, is left out.",
    });
  });

  test("are described up to the limit of the call, and to a hundred", async () => {
    const tables = Object.fromEntries(Array.from({ length: 130 }, (_, each) => [`t${each}`, table(0)]));
    const one = await session({ world: { shop: { tables } } });
    one.asked();
    expect((await many(one, 3)).details).toHaveLength(3);
    expect(one.asked()).toHaveLength(4);
    expect((await many(one)).details).toHaveLength(100);
  });

  test("end where the answers are too large together, with what was read", async () => {
    const tables = Object.fromEntries(
      Array.from({ length: 6 }, (_, each) => [`t${each}`, table(0, { location: "x".repeat(20 * 1_048_576) })]),
    );
    const one = await session({ world: { shop: { tables } } });
    const { details, truncated } = await many(one);
    expect(details).toHaveLength(3);
    expect((truncated as { reason: string }).reason).toEndWith(
      "The answers to this call are larger than 64 MiB together, the most it may take.",
    );
  });
});

test("a table with more columns than the tree shows says so", async () => {
  const fields = Array.from({ length: 5_001 }, (_, id) => ({ id, name: `c${id}`, type: "int", required: false }));
  const wide = table(0, { schemas: [{ "schema-id": 1, fields }] });
  const one = await session({ world: { shop: { tables: { wide } } } });
  const call = tree(one, { action: "describe", path: ["shop", "wide"], kind: "table" });
  expect(await refusalOf(call)).toMatchObject({
    message: "This has more than 5,000 columns, more than the tree shows. Use schema in the editor.",
  });
  expect((await one.run("schema shop.wide", { unlimited: true })).rows).toHaveLength(5_001);
});

test("a path that is none is refused before a request", async () => {
  const one = await session();
  one.asked();
  for (const request of [
    { action: "describe", path: ["shop"], kind: "table" },
    { action: "describe", path: ["shop", "a", "b"], kind: "table" },
    { action: "describe", path: ["shop..a", "b"], kind: "table" },
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- each is a call of its own.
    expect(await refusalOf(tree(one, request))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
  }
  expect(one.asked()).toEqual([]);
});

test("the namespace of the connection is the tree, also where its catalog may not be listed", async () => {
  const one = await session({
    connection: { schema: "shop" },
    world: SHOP,
    taken: ({ path }) => (path.endsWith("/namespaces") ? error(403, "ForbiddenException", "no") : undefined),
  });
  expect(await tree(one, { action: "containers" })).toEqual({
    containers: [{ path: ["shop"], name: "shop", level: 0, isSessionDefault: true }],
  });
});
