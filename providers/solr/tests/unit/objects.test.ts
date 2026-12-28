/** The tree: what each mode lists, and a collection's fields. */
import { describe, expect, test } from "bun:test";
import { type JsonObject, parseExact } from "../../src/answer";
import { countKinds, describeAll, describeOne, listNames } from "../../src/objects";
import { refused, scripted } from "../helpers/scripted";

const denied = (route: string) => (request: { readonly route: string }) => refused(403, { ...request, route } as never);
const field = (name: string, more: object = {}) => ({
  name,
  type: "string",
  multiValued: false,
  required: false,
  stored: true,
  docValues: true,
  useDocValuesAsStored: true,
  ...more,
});

describe("a listing", () => {
  test("of a SolrCloud is its collections and its aliases, by code point", async () => {
    const { send, requests } = scripted({
      collections: { collections: ["b", "a", "Z"] },
      aliases: { aliases: { goods: "a", all: "a,b" } },
    });
    expect(await listNames(send, "solrcloud", "collection")).toEqual(["Z", "a", "b"]);
    expect(await listNames(send, "solrcloud", "alias")).toEqual(["all", "goods"]);
    expect(await listNames(send, "solrcloud", "core")).toEqual([]);
    expect(await countKinds(send, "solrcloud")).toEqual({
      collection: { count: 3 },
      alias: { count: 2 },
      core: { count: 0 },
    });
    expect(requests.map(({ route }) => route)).toEqual(["collections", "aliases", "collections", "aliases"]);
  });

  test("of a standalone server is its cores, and nothing else is asked", async () => {
    const { send, requests } = scripted({ cores: { status: { b: {}, a: {} } } });
    expect(await countKinds(send, "std")).toEqual({
      collection: { count: 0 },
      alias: { count: 0 },
      core: { count: 2 },
    });
    expect(requests.map(({ route }) => route)).toEqual(["cores"]);
  });

  test("that is refused says so for its own kind alone", async () => {
    const { send } = scripted({ collections: { collections: ["a"] }, aliases: denied("aliases") });
    expect(await countKinds(send, "solrcloud")).toEqual({
      collection: { count: 1 },
      alias: { unavailable: "This user may not list aliases." },
      core: { count: 0 },
    });
  });

  test("that asks for a sign-in says so for its own kind alone", async () => {
    const aliases = (request: object) => refused(401, request as never);
    const { send } = scripted({ collections: { collections: ["a"] }, aliases });
    expect(await countKinds(send, "solrcloud")).toMatchObject({
      collection: { count: 1 },
      alias: { unavailable: "The server asks for a user name and a password." },
    });
  });

  test("of a server whose mode is not known asks nothing", async () => {
    const { send, requests } = scripted({});
    const unavailable = "This user may not list collections or cores.";
    expect(await countKinds(send, "unknown")).toEqual({
      collection: { unavailable },
      alias: { unavailable },
      core: { unavailable },
    });
    await expect(listNames(send, "unknown", "core")).rejects.toMatchObject({ kind: "permission" });
    expect(requests).toEqual([]);
  });

  test("holds 10,000 names, and an answer without them is not Solr's", async () => {
    const collections = (count: number) => ({ collections: Array.from({ length: count }, (_, at) => `c${at}`) });
    const list = (reply: object) => listNames(scripted({ collections: reply }).send, "solrcloud", "collection");
    expect(await list(collections(10_000))).toHaveLength(10_000);
    await expect(list(collections(10_001))).rejects.toThrow("more than 10,000 collections, more than the tree lists");
    for (const reply of [{}, { collections: [1] }, { collections: {} }]) {
      await expect(list(reply)).rejects.toThrow("not one of Solr");
    }
    // A SolrCloud without an alias answers an empty object.
    expect(await listNames(scripted({ aliases: { aliases: {} } }).send, "solrcloud", "alias")).toEqual([]);
  });
});

describe("a description", () => {
  const schema = {
    uniqueKey: { uniqueKey: "id" },
    fields: {
      fields: [
        field("title", { type: "text", default: "x" }),
        field("tags", { type: "strings", multiValued: true }),
        field("id", { required: true }),
        field("hidden", { stored: false, docValues: false }),
        field("lazy", { stored: false, useDocValuesAsStored: false }),
        field("dv", { stored: false }),
      ],
    },
  };

  test("holds the key first, the schema's fields and those of the index that no schema names", async () => {
    const { send } = scripted({
      ...schema,
      indexFields: {
        fields: {
          id: { type: "string", schema: "I-SD------OF-----l" },
          price_d: { type: "pdouble", schema: "I-SD------OF------", dynamicBase: "*_d" },
          many_ss: { type: "strings", schema: "I-SD-M----OF-----l" },
          a_ignored: { type: "ignored", schema: "I-----------------" },
        },
      },
    });
    const { path, columns, indexes, foreignKeys } = await describeOne(send, ["products"]);
    expect({ path, indexes, foreignKeys }).toEqual({ path: ["products"], indexes: [], foreignKeys: [] });
    expect(columns).toEqual([
      { name: "id", type: "string", nullable: false, isPrimary: true },
      { name: "title", type: "text", nullable: true, isPrimary: false, defaultValue: "x" },
      { name: "tags", type: "strings[]", nullable: true, isPrimary: false },
      { name: "hidden", type: "string", nullable: true, isPrimary: false, projectable: false },
      { name: "lazy", type: "string", nullable: true, isPrimary: false, projectable: false },
      { name: "dv", type: "string", nullable: true, isPrimary: false },
      { name: "a_ignored", type: "ignored", nullable: true, isPrimary: false, projectable: false },
      { name: "many_ss", type: "strings[]", nullable: true, isPrimary: false },
      { name: "price_d", type: "pdouble", nullable: true, isPrimary: false },
    ]);
  });

  test("goes without the index where that alone asks for a sign-in", async () => {
    const indexFields = (request: object) => refused(401, request as never);
    const { send } = scripted({ ...schema, collections: { collections: ["a"] }, indexFields });
    expect((await describeOne(send, ["a"])).columns).toHaveLength(6);
    expect((await describeAll(send, "solrcloud", "collection")).details).toHaveLength(1);
  });

  test("goes without the index where this user may not read it, and without a key where the schema has none", async () => {
    const { send } = scripted({
      ...schema,
      uniqueKey: (request) => refused(500, request, "null"),
      indexFields: denied("indexFields"),
    });
    const { columns } = await describeOne(send, ["products"]);
    expect(columns.map(({ name }) => name)).toEqual(["title", "tags", "id", "hidden", "lazy", "dv"]);
    expect(columns.some(({ isPrimary }) => isPrimary)).toBeFalse();
  });

  test("shows a field of a shape nobody expected as far as it can be read", async () => {
    const odd = { uniqueKey: { uniqueKey: "id" }, indexFields: { fields: { x: 5 } } };
    const { send } = scripted({
      ...odd,
      fields: { fields: [{ name: "a" }, 5, { type: "string" }, { name: "__proto__", type: "string" }] },
    });
    expect((await describeOne(send, ["products"])).columns).toEqual([
      { name: "a", type: "", nullable: true, isPrimary: false, projectable: false },
      { name: "__proto__", type: "string", nullable: true, isPrimary: false, projectable: false },
      { name: "x", type: "", nullable: true, isPrimary: false, projectable: false },
    ]);
  });

  test("shows a default as its text, and one that is no scalar as its JSON", async () => {
    const defaults = [true, 5, "9007199254740993", { a: ["x"] }, [1], null];
    const { send } = scripted({
      ...schema,
      fields: { fields: defaults.map((value, at) => field(`f${at}`, { default: value })) },
      indexFields: { fields: {} },
    });
    const { columns } = await describeOne(send, ["products"]);
    expect(columns.map(({ defaultValue }) => defaultValue)).toEqual([
      "true",
      "5",
      "9007199254740993",
      '{"a":["x"]}',
      "[1]",
      "null",
    ]);
    const long = parseExact('{"fields":[{"name":"n","type":"plong","default":9007199254740993}]}') as JsonObject;
    const raw = scripted({ ...schema, fields: long, indexFields: { fields: {} } });
    expect((await describeOne(raw.send, ["products"])).columns[0]?.defaultValue).toBe("9007199254740993");
  });

  test("a path of another length or form sends nothing", async () => {
    const { send, requests } = scripted(schema);
    for (const path of [[], ["a", "b"]]) {
      await expect(describeOne(send, path)).rejects.toMatchObject({ kind: "refused-before-send" });
    }
    expect(requests).toEqual([]);
  });
});

describe("every description of a kind", () => {
  const names = (count: number) => Array.from({ length: count }, (_, at) => `c${String(at).padStart(4, "0")}`);
  const described = {
    uniqueKey: { uniqueKey: "id" },
    fields: { fields: [field("id")] },
    indexFields: { fields: { id: { type: "string" }, name_s: { type: "string", schema: "I-SD" } } },
  };

  test("holds the fields of the schema and of the index, at most 200 or the limit", async () => {
    const { send, requests } = scripted({ collections: { collections: names(201) }, ...described });
    const { details, truncated } = await describeAll(send, "solrcloud", "collection");
    expect(details).toHaveLength(200);
    expect(truncated).toEqual({ limit: 200, reason: "The first 200 by name are described." });
    expect(details[0]?.columns.map(({ name }) => name)).toEqual(["id", "name_s"]);
    expect(requests).toHaveLength(601);
    const few = await describeAll(send, "solrcloud", "collection", 3);
    expect(few.details.map(({ path }) => path)).toEqual([["c0000"], ["c0001"], ["c0002"]]);
  });

  test("leaves out one that is gone, one this user may not read and one no request can name", async () => {
    const { send } = scripted({
      collections: { collections: ["gone", "mine", "not mine", "theirs"] },
      ...described,
      fields: (request) =>
        request.name === "gone"
          ? refused(404, request)
          : request.name === "theirs"
            ? refused(403, request)
            : described.fields,
    });
    const { details, truncated } = await describeAll(send, "solrcloud", "collection");
    expect(details.map(({ path }) => path)).toEqual([["mine"]]);
    expect(truncated).toBeUndefined();
  });

  test("leaves out one that asks somebody without a user name to sign in", async () => {
    const { send } = scripted({
      collections: { collections: ["closed", "open"] },
      ...described,
      fields: (request) => (request.name === "closed" ? refused(401, request) : described.fields),
    });
    expect((await describeAll(send, "solrcloud", "collection")).details.map(({ path }) => path)).toEqual([["open"]]);
  });

  test("is refused where every one is, and a fault is no refusal", async () => {
    const collections = { collections: ["a", "b"] };
    const { send } = scripted({ collections, ...described, fields: (request) => refused(403, request) });
    await expect(describeAll(send, "solrcloud", "collection")).rejects.toMatchObject({ kind: "permission" });
    const broken = scripted({ collections, ...described, fields: (request) => refused(500, request, "broken") });
    await expect(describeAll(broken.send, "solrcloud", "collection")).rejects.toThrow("broken");
  });
});
