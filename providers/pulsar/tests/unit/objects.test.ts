/** The tree over a server's lists, and that none of its calls opens a topic. */
import { describe, expect, test } from "bun:test";
import { connected, failureOf } from "../helpers/client";
import { type FakeTopic, page, reason } from "../helpers/pulsar-server";
import {
  countObjects,
  createTopics,
  describeAll,
  describeOne,
  listContainers,
  listObjects,
  MAX_LISTED,
} from "../../src/objects";

const SHOP = ["acme", "shop"];
const EVERY = { tenant: undefined, namespace: undefined };
const TOPICS: Record<string, FakeTopic> = {
  "acme/shop/orders": {},
  "acme/shop/a bç": {},
  "acme/shop/parts": { partitions: 2 },
  "acme/shop/lost-partition-7": {},
  "acme/shop/parts-partition-2147483648": {},
  "acme/empty/x": {},
  "beta/shop/y": {},
};
const names = async (work: Promise<readonly { readonly name: string }[]>) => (await work).map(({ name }) => name);

async function tree(topics = TOPICS) {
  const own = await connected({ topics });
  const reader = own.reader();
  const kept = createTopics();
  return {
    ...own,
    of: reader,
    kept,
    list: (kind: string, container = SHOP) => names(listObjects(kept, reader, container, kind)),
  };
}

describe("the levels above the topics", () => {
  test("are the tenants and the namespaces of one", async () => {
    const { of } = await tree();
    expect(await listContainers(of, EVERY)).toEqual([
      { path: ["acme"], name: "acme", level: 0 },
      { path: ["beta"], name: "beta", level: 0 },
    ]);
    expect(await listContainers(of, EVERY, ["acme"])).toEqual([
      { path: ["acme", "empty"], name: "empty", level: 1 },
      { path: SHOP, name: "shop", level: 1 },
    ]);
  });

  test("are what the connection names, without a request", async () => {
    const { of, server } = await tree();
    const scope = { tenant: "acme", namespace: "shop" };
    expect(await names(listContainers(of, scope))).toEqual(["acme"]);
    expect(await listContainers(of, scope, ["acme"])).toEqual([{ path: SHOP, name: "shop", level: 1 }]);
    expect(server.requests).toEqual([]);
    expect(await names(listContainers(of, { tenant: "acme", namespace: undefined }, ["acme"]))).toEqual([
      "empty",
      "shop",
    ]);
  });

  test("that may not be listed name the field to fill in", async () => {
    const { of, server } = await tree();
    server.answers.set("tenants", reason(401, "MARKER"));
    server.answers.set("namespaces", reason(403, "MARKER"));
    expect(await failureOf(listContainers(of, EVERY))).toMatchObject({
      kind: "permission",
      message: "This user may not list the tenants. Fill in Tenant in the connection.",
    });
    expect(await failureOf(listContainers(of, EVERY, ["acme"]))).toMatchObject({
      kind: "permission",
      message: "This user may not list the namespaces of the tenant. Fill in Tenant and Namespace in the connection.",
    });
  });

  test("leave out a name that is none", async () => {
    const { of, server } = await tree();
    server.answers.set("tenants", { body: ["acme", 7, "a/b", ".."] });
    server.answers.set("namespaces", { body: ["acme/shop", "beta/x", "acme/standalone/old", null] });
    expect(await names(listContainers(of, EVERY))).toEqual(["acme"]);
    expect(await names(listContainers(of, EVERY, ["acme"]))).toEqual(["shop"]);
  });
});

describe("the topics", () => {
  test("have their partitions under the topic they belong to, and one without it stays", async () => {
    const { list, of, kept, server } = await tree();
    expect(await list("topic")).toEqual(["a bç", "lost-partition-7", "orders", "parts-partition-2147483648"]);
    expect(await list("partitioned_topic")).toEqual(["parts"]);
    expect(await list("scalable_topic")).toEqual([]);
    expect(await list("another")).toEqual([]);
    expect(await countObjects(kept, of, SHOP)).toEqual({
      topic: { count: 4 },
      partitioned_topic: { count: 1 },
      scalable_topic: { count: 0 },
    });
    expect(server.asked().toSorted()).toEqual(["partitioned", "scalable", "topics"]);
  });

  test("are asked for again after a while, and by namespace", async () => {
    const { of, server } = await tree();
    let now = 0;
    const kept = createTopics(() => now);
    const list = (container: readonly string[]) => names(listObjects(kept, of, container, "topic"));
    await list(SHOP);
    server.topics.set("acme/shop/new", {});
    now = 4_999;
    expect(await list(SHOP)).not.toContain("new");
    expect(await list(["acme", "empty"])).toEqual(["x"]);
    now = 5_000;
    expect(await list(SHOP)).toContain("new");
  });

  test("of a server without scalable ones are listed all the same, and another failure is one", async () => {
    const { list, server } = await tree();
    server.answers.set("scalable", page(404));
    expect(await list("topic")).toHaveLength(4);
    const other = await tree();
    other.server.answers.set("scalable", page(503));
    expect((await failureOf(other.list("topic"))).kind).toBe("database");
  });

  test("that are scalable are listed and have no columns", async () => {
    const { list, server, of, kept } = await tree();
    server.answers.set("scalable", { body: ["topic://acme/shop/big", "topic://beta/shop/other", 7] });
    expect(await list("scalable_topic")).toEqual(["big"]);
    expect(await describeOne(kept, of, [...SHOP, "big"], "scalable_topic")).toMatchObject({ columns: [] });
    expect((await failureOf(describeOne(kept, of, [...SHOP, "MARKER"], "scalable_topic"))).message).toBe(
      "The topic does not exist.",
    );
  });

  test.each(["topics", "partitioned", "scalable"])("are counted as not readable where %s is refused", async (name) => {
    const { of, kept, list, server } = await tree();
    server.answers.set(name, reason(401, "MARKER"));
    const unavailable = "This user may not list the topics of the namespace.";
    expect(await countObjects(kept, of, SHOP)).toEqual({
      topic: { unavailable },
      partitioned_topic: { unavailable },
      scalable_topic: { unavailable },
    });
    expect((await failureOf(list("topic"))).message).toBe(unavailable);
  });

  test("past 10,000 of a kind are cut by name, and the count says so", async () => {
    const { of, kept, list, server } = await tree();
    const body = Array.from(
      { length: MAX_LISTED + 1 },
      (_, at) => `persistent://acme/shop/t${String(at).padStart(6, "0")}`,
    );
    server.answers.set("topics", { body: body.toReversed() });
    const listed = await list("topic");
    expect([listed.length, listed[0], listed.at(-1)]).toEqual([MAX_LISTED, "t000000", "t009999"]);
    expect((await countObjects(kept, of, SHOP)).topic).toEqual({
      count: MAX_LISTED,
      sampledFrom: "the first 10,000 by name",
    });
    expect((await describeAll(kept, of, { container: SHOP, kind: "topic" })).truncated).toEqual({
      limit: 200,
      reason: "The first 200 of 10001 by name are described.",
    });
  });
});

describe("a description", () => {
  test("has the columns of a read, with the partition where there are some", async () => {
    const { of, kept } = await tree();
    const { columns, indexes, foreignKeys } = await describeOne(kept, of, [...SHOP, "orders"], "topic");
    expect(columns.map(({ name }) => name).slice(0, 3)).toEqual(["id", "published", "key"]);
    expect(columns.filter(({ isPrimary }) => isPrimary).map(({ name }) => name)).toEqual(["id"]);
    expect([indexes, foreignKeys]).toEqual([[], []]);
    const partitioned = await describeOne(kept, of, [...SHOP, "parts"], "partitioned_topic");
    expect(partitioned.columns.map(({ name }) => name).slice(0, 2)).toEqual(["id", "partition"]);
  });

  test("of a topic that is gone, or of a path of another form, is refused", async () => {
    const { of, kept, server } = await tree();
    expect((await failureOf(describeOne(kept, of, [...SHOP, "MARKER"], "topic"))).message).toBe(
      "The topic does not exist.",
    );
    const before = server.requests.length;
    for (const path of [
      [],
      ["acme"],
      SHOP,
      [...SHOP, "a", "b"],
      ["..", "shop", "a"],
      [...SHOP, ".."],
      [...SHOP, "a/b"],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one call after another.
      expect(await failureOf(describeOne(kept, of, path, "topic"))).toMatchObject({ kind: "refused-before-send" });
    }
    expect((await failureOf(countObjects(kept, of, ["acme"]))).kind).toBe("refused-before-send");
    expect(server.requests.length).toBe(before);
  });

  test("of every topic takes no request beyond the list", async () => {
    const { of, kept, server } = await tree();
    const { details, truncated } = await describeAll(kept, of, { container: SHOP, kind: "topic", limit: 2 });
    expect(details.map(({ path }) => path.at(-1))).toEqual(["a bç", "lost-partition-7"]);
    expect(truncated).toEqual({ limit: 2, reason: "The first 2 of 4 by name are described." });
    expect(await describeAll(kept, of, { container: SHOP, kind: "another" })).toEqual({ details: [] });
    expect(server.requests).toHaveLength(3);
  });
});
