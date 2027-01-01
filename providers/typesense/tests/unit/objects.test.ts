/** The tree: each kind from its list, and what is left out where the key, the version or a bound does not allow more. */
import { describe, expect, test } from "bun:test";
import type { IndexSchema } from "@libredb/provider-sdk/calls";
import { holdsKey } from "../../src/errors";
import { countKinds, describeAll, describeOne, type Kind, listObjects } from "../../src/objects";
import type { TypesenseRequest } from "../../src/routes";
import { capturedSend, VERSIONS } from "../helpers/captures";
import { NO_COLLECTION, NO_ROUTE, NOT_ALLOWED, scripted } from "../helpers/scripted";

const COLLECTIONS = ["..", "a/b c", "auto", "empty", "notes", "orders", "popular", "shop", "types", "vectors"];
const KINDS: readonly Kind[] = [
  "collection",
  "alias",
  "synonym_set",
  "curation_set",
  "preset",
  "stopwords",
  "analytics_rule",
  "key",
];
const NEITHER = (what: string) => `This version keeps ${what} with each collection: open a collection's source.`;

describe.each(VERSIONS)("the captured answers of %s", (version) => {
  test("are counted, and what the version keeps elsewhere says where", async () => {
    const { send } = capturedSend(version);
    const counts = await countKinds(send);
    expect(Object.keys(counts)).toEqual([...KINDS]);
    const old = version === "29.1";
    expect(counts).toMatchObject({
      collection: { count: 10 },
      alias: { count: 2 },
      synonym_set: old ? { unavailable: NEITHER("synonyms") } : { count: 1 },
      curation_set: old ? { unavailable: NEITHER("curations") } : { count: 1 },
      preset: { count: 1 },
      stopwords: { count: 1 },
      analytics_rule: { count: 1 },
    });
    expect(counts.key).toHaveProperty("count");
  });

  test("list the collections by name with their documents, and a key by what it was called", async () => {
    const { send, asked } = capturedSend(version);
    const collections = await listObjects(send, "collection");
    expect(collections.map(({ name }) => name)).toEqual(COLLECTIONS);
    expect(collections[5]).toEqual({ path: ["orders"], name: "orders", kind: "collection", rowCount: 5_000 });
    expect(asked).toEqual(["GET /collections?limit=10001&exclude_fields=fields"]);
    const keys = await listObjects(send, "key");
    expect(keys[0]?.path).toEqual(["0"]);
    expect(keys.map(({ name }) => name)).toContain("without documents:search");
  });

  test("describe a collection by its schema, with what each field is there for", async () => {
    const { send } = capturedSend(version);
    const orders = await describeOne(send, ["orders"], "collection");
    expect(orders.columns).toEqual([
      { name: "id", type: "string", nullable: false, isPrimary: true },
      { name: "name", type: "string", nullable: false, isPrimary: false },
      { name: "region", type: "string", nullable: false, isPrimary: false },
      { name: "amount", type: "float", nullable: false, isPrimary: false },
      { name: "n", type: "int32", nullable: false, isPrimary: false },
    ]);
    expect((orders.indexes as readonly IndexSchema[]).map(({ name, columns }) => [name, columns])).toEqual([
      ["search", ["name", "region", "amount", "n"]],
      ["facet", ["region", "amount"]],
      ["sort", ["region", "amount", "n"]],
    ]);
    const vectors = await describeOne(send, ["vectors"], "collection");
    expect(vectors.columns.map(({ type }) => type)).toEqual(["string", "string", "float[4]"]);
    const types = await describeOne(send, ["types"], "collection");
    expect(types.columns.find(({ name }) => name === "hidden")).toMatchObject({ nullable: true, projectable: false });
    expect((types.indexes as readonly IndexSchema[]).find(({ name }) => name === "infix")?.columns).toEqual(["s"]);
    // A rule for fields to come is none of them.
    const auto = await describeOne(send, ["auto"], "collection");
    expect(auto.columns.every(({ name }) => !name.includes("*"))).toBe(true);
  });

  test("describe an alias by the collection it names, and all of them at once", async () => {
    const { send, asked } = capturedSend(version);
    const alias = await describeOne(send, ["all orders"], "alias");
    expect(alias).toMatchObject({ path: ["all orders"], columns: { length: 5 } });
    await expect(describeOne(send, ["dangling"], "alias")).rejects.toThrow(
      "The collection this alias names does not exist.",
    );
    const all = await describeAll(send, "collection");
    expect(all.details.map(({ path }) => path)).toEqual(COLLECTIONS.map((name) => [name]));
    expect(all).not.toHaveProperty("truncated");
    expect(asked.slice(-2)).toEqual([
      "GET /collections?limit=10001&exclude_fields=fields",
      "GET /collections?limit=10001",
    ]);
    const aliases = await describeAll(send, "alias");
    expect(aliases.details.map(({ path }) => path)).toEqual([["all orders"]]);
  });
});

describe("the model of a field", () => {
  test("is named in its type, and nothing else of it is", async () => {
    const field = {
      name: "v",
      type: "float[]",
      num_dim: 384,
      embed: { from: ["t"], model_config: { model_name: "openai/small", api_key: "sk-abcdef" } },
    };
    const { send } = scripted({ collection: { name: "b", fields: [field, { name: "w", type: "float[]" }] } });
    const detail = await describeOne(send, ["b"], "collection");
    expect(detail.columns.map(({ type }) => type)).toEqual([
      "string",
      "float[384], embedded by openai/small",
      "float[]",
    ]);
    expect(JSON.stringify(detail)).not.toContain("sk-");
  });
});

describe("a key that may not read a list", () => {
  test("sees the others, and what it lacks", async () => {
    for (const refusedKind of KINDS) {
      const { send } = capturedSend("30.2", ({ route }) => route === LISTS[refusedKind]);
      // oxlint-disable-next-line no-await-in-loop -- one kind at a time.
      const counts = await countKinds(send);
      for (const kind of KINDS) {
        if (kind !== refusedKind) expect(counts[kind]).toHaveProperty("count");
        else expect(counts[kind]).toMatchObject({ unavailable: expect.stringContaining("This key may not list") });
      }
    }
  });

  test("any other failure is the count's own", async () => {
    const { send } = scripted({ collections: holdsKey() });
    await expect(countKinds(send)).rejects.toMatchObject({ kind: "connection" });
  });

  test("a list asked for alone is refused with the version's reason", async () => {
    const { send } = scripted({ synonymSets: NO_ROUTE({ route: "synonymSets" }) });
    await expect(listObjects(send, "synonym_set")).rejects.toMatchObject({
      kind: "query",
      message: NEITHER("synonyms"),
    });
  });
});

const LISTS: Readonly<Record<Kind, TypesenseRequest["route"]>> = {
  collection: "collections",
  alias: "aliases",
  synonym_set: "synonymSets",
  curation_set: "curationSets",
  preset: "presets",
  stopwords: "stopwords",
  analytics_rule: "analyticsRules",
  key: "keys",
};

describe("many collections", () => {
  const named = (count: number) =>
    Array.from({ length: count }, (_, at) => ({
      name: `c${String(at).padStart(5, "0")}`,
      num_documents: 1,
      fields: [],
    }));

  test("are described up to a number, each by itself where there are more", async () => {
    let [now, most] = [0, 0];
    const { send, routes } = scripted({
      collections: named(300),
      collection: async ({ name }: TypesenseRequest) => {
        now += 1;
        most = Math.max(most, now);
        await Promise.resolve();
        now -= 1;
        return name === "c00007" ? NO_COLLECTION({ route: "collection", name }) : { name, fields: [] };
      },
    });
    const { details, truncated } = await describeAll(send, "collection");
    // One is gone since it was listed.
    expect(details).toHaveLength(199);
    expect(truncated).toEqual({ limit: 200, reason: "The first 200 collections by name are described." });
    expect(routes().filter((route) => route === "collection")).toHaveLength(200);
    expect(most).toBeLessThanOrEqual(4);
  });

  test("of which the key may read none by itself throw the refusal, and a failure ends them", async () => {
    const refusedEach = scripted({
      collections: named(3),
      collection: ({ name = "" }: TypesenseRequest) => NOT_ALLOWED({ route: "collection", name }),
    });
    await expect(describeAll(refusedEach.send, "collection", 2)).rejects.toMatchObject({ kind: "permission" });
    const broken = scripted({ collections: named(300), collection: holdsKey() });
    await expect(describeAll(broken.send, "collection")).rejects.toMatchObject({ kind: "connection" });
    expect(broken.requests.length).toBeLessThanOrEqual(5);
  });

  test("are listed up to 10,000", async () => {
    expect(await listObjects(scripted({ collections: named(10_000) }).send, "collection")).toHaveLength(10_000);
    await expect(listObjects(scripted({ collections: named(10_001) }).send, "collection")).rejects.toThrow(
      "This server has more than 10,000 collections, more than the tree lists.",
    );
  });
});

test.each<[string, Kind, unknown]>([
  ["no list", "collection", {}],
  ["another member", "alias", { collections: [] }],
  ["an entry without a name", "preset", { presets: [{}] }],
  ["an entry that is none", "collection", [5]],
])("an answer with %s is none of Typesense", async (_what, kind, body) => {
  const { send } = scripted({ [LISTS[kind]]: body });
  await expect(listObjects(send, kind)).rejects.toMatchObject({ kind: "connection" });
});

test("an object is named by one name", async () => {
  const { send, requests } = scripted({});
  for (const path of [[], ["a", "b"]]) {
    // oxlint-disable-next-line no-await-in-loop -- one path at a time.
    await expect(describeOne(send, path, "collection")).rejects.toMatchObject({ kind: "refused-before-send" });
  }
  await expect(describeOne(scripted({ collection: { name: "b" } }).send, ["b"], "collection")).rejects.toThrow(
    "not one of Typesense",
  );
  expect(requests).toEqual([]);
});
