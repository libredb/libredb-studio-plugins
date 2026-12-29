/** The tree: the indexes, their fields, and what is left out where the key or a bound does not allow more. */
import { describe, expect, test } from "bun:test";
import { holdsKey, MeilisearchError } from "../../src/errors";
import { countIndexes, describeAll, describeOne, listIndexes, listNames } from "../../src/objects";
import type { MeilisearchRequest } from "../../src/routes";
import { capturedSend, VERSIONS } from "../helpers/captures";
import { NO_INDEX, NOT_ALLOWED, refused, scripted } from "../helpers/scripted";

const listOf = (...names: readonly unknown[]) => ({ results: names.map((uid) => ({ uid })), offset: 0, limit: 10_001 });
const typesOf = (detail: { readonly columns: readonly { readonly name: string; readonly type: string }[] }) =>
  Object.fromEntries(detail.columns.map(({ name, type }) => [name, type]));
/** The indexes the captured servers hold. */
const INDEXES = ["empty", "movies", "nested", "remote", "types", "vectors"];
const TOO_LARGE = new MeilisearchError("byte-budget-refusal", "too large");

describe.each(VERSIONS)("the captured answers of %s", (version) => {
  test("are the list and its count", async () => {
    const { send } = capturedSend(version);
    expect(await countIndexes(send)).toEqual({ index: { count: 6 } });
    expect((await listIndexes(send)).map(({ path, name, kind }) => [path, name, kind])).toEqual(
      INDEXES.map((name) => [[name], name, "index"]),
    );
  });

  test("describe an index by its first documents, its key and what may be filtered and sorted", async () => {
    const { send } = capturedSend(version);
    const detail = await describeOne(send, ["movies"]);
    expect(typesOf(detail)).toEqual({ id: "integer", title: "text", genre: "text", year: "integer", n: "integer" });
    expect(detail.columns.filter(({ isPrimary }) => isPrimary)).toEqual([
      { name: "id", type: "integer", nullable: false, isPrimary: true, provenance: "sampled" },
    ]);
    expect(detail.indexes).toEqual([
      { name: "filterable", columns: ["genre", "year", "n", "id"], unique: false },
      { name: "sortable", columns: ["id", "year"], unique: false },
    ]);
    expect(typesOf(await describeOne(send, ["types"]))).toMatchObject({
      ...{ key: "integer", big: "integer", half: "number", flag: "boolean", none: "unknown", list: "array" },
    });
    expect((await describeAll(send)).details.map(({ path }) => path)).toEqual(INDEXES.map((name) => [name]));
  });
});

describe("the list", () => {
  test("of a key that may not list says what to do, and the count says it without failing", async () => {
    const { send } = scripted({ indexes: NOT_ALLOWED() });
    await expect(listIndexes(send)).rejects.toMatchObject({
      kind: "permission",
      message: "This key may not list indexes. Name the index in the request.",
    });
    expect(await countIndexes(send)).toEqual({ index: { unavailable: expect.stringContaining("may not list") } });
    await expect(countIndexes(scripted({ indexes: refused(500, "internal", "broken") }).send)).rejects.toThrow(
      "broken",
    );
  });

  test("of more than ten thousand is refused, and one of names that are none is no answer", async () => {
    const many = scripted({ indexes: listOf(...Array.from({ length: 10_001 }, (_, at) => `i${at}`)) });
    await expect(listNames(many.send)).rejects.toThrow("This server has more than 10,000 indexes");
    expect(many.requests).toEqual([{ route: "indexes", params: { limit: "10001" } }]);
    for (const wrong of [5, "a/b", "", "..", undefined]) {
      // oxlint-disable-next-line no-await-in-loop -- one name after the other.
      await expect(listNames(scripted({ indexes: listOf(wrong) }).send)).rejects.toThrow("not one of Meilisearch");
    }
  });
});

describe("a description", () => {
  const index = { uid: "i", primaryKey: "id" };
  const described = (documents: readonly object[], more: Parameters<typeof scripted>[0] = {}) =>
    describeOne(scripted({ index, indexStats: {}, settings: {}, fetch: { results: documents }, ...more }).send, ["i"]);

  test("joins the types it met, and a whole number beside a fraction is a number", async () => {
    const big = JSON.rawJSON("9007199254740993");
    const detail = await described([
      { a: 1, b: 1, c: null, _geo: { lat: 1, lng: 2 }, d: big, e: JSON.rawJSON("1.00000000000000001") },
      { a: 1.5, b: "x", c: null, _geo: { lat: 1, lng: 2 }, d: [], e: {} },
    ]);
    expect(typesOf(detail)).toEqual({
      ...{ a: "number", b: "text | integer", c: "unknown", _geo: "geo", d: "integer | array", e: "number | object" },
    });
    expect(typesOf(await described([{ _geo: "x" }]))).toEqual({ _geo: "text" });
  });

  test("names the fields the server counts that no sampled document has, and none inside a column", async () => {
    const fieldDistribution = { "a.b": 1, late: 1, "x.y": 2 };
    expect(typesOf(await described([{ a: { b: 1 } }], { indexStats: { fieldDistribution } }))).toEqual({
      ...{ a: "object", late: "unknown", "x.y": "unknown" },
    });
  });

  test("reads the attributes of a setting written as patterns", async () => {
    const filterableAttributes = ["a", { attributePatterns: ["b*", 5], features: {} }, { other: 1 }, 7];
    const { indexes } = await described([], { settings: { filterableAttributes, sortableAttributes: "x" } });
    expect(indexes).toEqual([{ name: "filterable", columns: ["a", "b*"], unique: false }]);
  });

  test("takes fewer documents where they are too large, and none where five are", async () => {
    const limits: unknown[] = [];
    const fetch = ({ body, maxMib }: MeilisearchRequest) => {
      const { limit } = JSON.parse(body ?? "") as { limit: number };
      limits.push([limit, maxMib]);
      return limit > 5 ? TOO_LARGE : { results: [{ a: 1 }] };
    };
    expect(typesOf(await described([], { fetch }))).toEqual({ a: "integer" });
    expect(limits).toEqual([
      [50, 8],
      [5, 8],
    ]);
    expect((await described([], { fetch: TOO_LARGE })).columns).toEqual([]);
  });

  test("goes without what the key may not read, but not without the index itself", async () => {
    const no = NOT_ALLOWED();
    const none = await described([], { fetch: no, settings: no, indexStats: no });
    expect(none).toEqual({ path: ["i"], columns: [], indexes: [], foreignKeys: [] });
    await expect(described([], { index: no })).rejects.toMatchObject({ kind: "permission" });
    await expect(described([], { fetch: refused(500, "internal", "broken") })).rejects.toThrow("broken");
  });

  test("goes without the sample where a document holds the key, and has the fields the server counts", async () => {
    const indexStats = { fieldDistribution: { title: 3 } };
    expect(typesOf(await described([], { fetch: holdsKey(false), indexStats }))).toEqual({ title: "unknown" });
  });

  test("of more fields than the tree shows is refused", async () => {
    const wide = Object.fromEntries(Array.from({ length: 5_001 }, (_, at) => [`f${at}`, 1]));
    await expect(described([wide])).rejects.toThrow("This index has more than 5,000 fields");
    await expect(describeOne(scripted({}).send, [])).rejects.toMatchObject({ kind: "refused-before-send" });
  });
});

describe("the descriptions of all", () => {
  const all = (names: readonly string[], index: (name: string) => unknown, limit?: number) =>
    describeAll(
      scripted({
        indexes: listOf(...names),
        index: ({ index: name }: MeilisearchRequest) => index(name ?? ""),
        ...{ indexStats: {}, settings: {}, fetch: { results: [] } },
      }).send,
      limit,
    );
  const names = Array.from({ length: 12 }, (_, at) => `i${at}`);
  const found = (name: string) => ({ uid: name, primaryKey: null });

  test("leave out one that is gone or may not be read, in the order of the list", async () => {
    const { details, truncated } = await all(names, (name) =>
      name === "i3" ? NO_INDEX() : name === "i5" ? NOT_ALLOWED() : found(name),
    );
    expect(details.map(({ path }) => path[0])).toEqual(names.filter((name) => name !== "i3" && name !== "i5"));
    expect(truncated).toBeUndefined();
    await expect(all(names, () => NOT_ALLOWED())).rejects.toMatchObject({ kind: "permission" });
    await expect(all(names, () => refused(500, "internal", "broken"))).rejects.toThrow("broken");
  });

  test("end at the limit, and say so", async () => {
    expect(await all(names, found, 5)).toMatchObject({
      details: { length: 5 },
      truncated: { limit: 5, reason: "The first 5 indexes the server lists are described." },
    });
  });

  test("end where the answers are larger than one call may take, with what was read", async () => {
    let asked = 0;
    const { details, truncated } = await all(names, (name) => (++asked > 6 ? TOO_LARGE : found(name)));
    expect(details.length).toBeGreaterThan(0);
    expect(truncated?.limit).toBe(details.length);
    expect(truncated?.reason).toContain(`${details.length} of the 12 indexes are described`);
    await expect(all(names, () => TOO_LARGE)).rejects.toBe(TOO_LARGE);
  });
});
