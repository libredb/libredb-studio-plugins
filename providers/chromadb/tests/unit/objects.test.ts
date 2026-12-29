/** The tree: what each call asks for, and what a server's odd answer or refusal becomes. */
import { describe, expect, test } from "bun:test";
import {
  countObjects,
  describeAll,
  describeOne,
  listContainers,
  listDatabases,
  listObjects,
  placeOf,
} from "../../src/objects";
import { ChromadbError } from "../../src/errors";
import { ID } from "../helpers/fake-server";
import { NOT_ALLOWED, refused, scripted } from "../helpers/scripted";

const named = (...names: string[]) => names.map((name) => ({ id: ID, name, dimension: 2 }));
const numbered = (count: number) => named(...Array.from({ length: count }, (_, at) => `n${at}`));
const sampled = (...metadatas: unknown[]) => ({
  ids: metadatas.map((_, at) => `r${at}`),
  metadatas,
  uris: metadatas.map(() => null),
});

describe("the databases", () => {
  test("are those of the tenant by name, or the connection's own, for which nothing is asked", async () => {
    const { send, requests } = scripted({ databases: named("b", "B", "a") });
    expect((await listContainers(send, undefined)).containers).toEqual(
      ["B", "a", "b"].map((name) => ({ path: [name], name, level: 0 })),
    );
    expect(await listContainers(send, "x")).toEqual({ containers: [{ path: ["x"], name: "x", level: 0 }] });
    expect(requests).toEqual([{ route: "databases" }]);
  });

  test("an entry without a name a path can hold is left out, and one named twice is there once", async () => {
    const odd = [...named("a", "..", "a\nb", ""), null, {}, { name: 5 }, ...named("a")];
    expect(await listDatabases(scripted({ databases: odd }).send)).toEqual(["a"]);
    await expect(listDatabases(scripted({ databases: {} }).send)).rejects.toThrow("not one of Chroma");
  });

  test("more than 1,000 are not listed", async () => {
    expect(await listDatabases(scripted({ databases: numbered(1_000) }).send)).toHaveLength(1_000);
    await expect(listDatabases(scripted({ databases: numbered(1_001) }).send)).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message: "This tenant has more than 1,000 databases, more than the tree lists. Fill in Database.",
    });
  });

  test("a sign-in that may not list them is told what to fill in, and another failure is one", async () => {
    expect(await listContainers(scripted({ databases: NOT_ALLOWED() }).send, undefined)).toEqual({
      containers: [],
      needsConfiguration: "fill in Database, since this sign-in may not list the databases",
    });
    const broken = refused(500, "InternalError", "broken");
    await expect(listContainers(scripted({ databases: broken }).send, undefined)).rejects.toBe(broken);
  });
});

describe("the collections", () => {
  test("are counted by the server and listed by name", async () => {
    const { send, requests } = scripted({ collectionsCount: "2", collections: named("b", "a") });
    expect(await countObjects(send, ["d"])).toEqual({ collection: { count: 2 } });
    expect(await listObjects(send, ["d"])).toEqual([
      { path: ["d", "a"], name: "a", kind: "collection" },
      { path: ["d", "b"], name: "b", kind: "collection" },
    ]);
    expect(requests).toEqual([
      { route: "collectionsCount", database: "d" },
      { route: "collections", database: "d" },
    ]);
  });

  test("a count that may not be read says so, and one that is no number is not Chroma's", async () => {
    expect(await countObjects(scripted({ collectionsCount: NOT_ALLOWED() }).send, ["d"])).toEqual({
      collection: { unavailable: expect.stringContaining("may not") },
    });
    await expect(countObjects(scripted({ collectionsCount: {} }).send, ["d"])).rejects.toThrow("not one of Chroma");
    const broken = refused(500, "InternalError", "broken");
    await expect(countObjects(scripted({ collectionsCount: broken }).send, ["d"])).rejects.toBe(broken);
  });

  test("more than 5,000 are not listed", async () => {
    await expect(listObjects(scripted({ collections: numbered(5_001) }).send, ["d"])).rejects.toThrow(
      "This database has more than 5,000 collections, more than the tree lists. Its collections can be read by name in the editor.",
    );
  });

  test("a path of another length is refused before a request", async () => {
    const { send, requests } = scripted({});
    for (const container of [[], ["d", "c"]]) {
      // oxlint-disable-next-line no-await-in-loop -- one path at a time, so a failure names its own.
      await expect(listObjects(send, container)).rejects.toMatchObject({ kind: "refused-before-send" });
    }
    for (const path of [["d"], ["d", "c", "x"]]) expect(() => placeOf(path)).toThrow("Nothing was sent.");
    expect(requests).toEqual([]);
  });
});

describe("the columns of a collection", () => {
  const columnsOf = async (collection: object, get: unknown) => {
    const { send } = scripted({ collection: { id: ID, name: "c", ...collection }, get });
    return (await describeOne(send, ["d", "c"])).columns.map(({ name, type, nullable, isPrimary, provenance }) =>
      [name, type, nullable, isPrimary, provenance].filter((each) => each !== undefined),
    );
  };

  test("are a record's own and the keys of the sample with the types seen, by name", async () => {
    const metadatas = [
      { n: 1, id: "x", tags: ["a"] },
      { n: "two", id: "y" },
      { n: null, id: "z", b: true },
    ];
    expect(await columnsOf({ dimension: 384 }, sampled(...metadatas))).toEqual([
      ["id", "string", false, true],
      ["document", "string", true, false],
      ["embedding", "float32[384]", true, false],
      ["b", "boolean", true, false, "sampled"],
      ["metadata.id", "string", false, false, "sampled"],
      ["n", "number | string", true, false, "sampled"],
      ["tags", "array", true, false, "sampled"],
    ]);
    const long = '{"ids":["a"],"uris":["u"],"metadatas":[{"n":9007199254740993}]}';
    expect(await columnsOf({}, long)).toEqual([
      ["id", "string", false, true],
      ["document", "string", true, false],
      ["uri", "string", true, false],
      ["n", "number", false, false, "sampled"],
    ]);
  });

  test("an empty collection has its records' own alone", async () => {
    expect((await columnsOf({ dimension: null }, sampled())).map(([name]) => name)).toEqual(["id", "document"]);
  });

  test("the sample is the first 50 records, and fewer where they are too large", async () => {
    let left = 2;
    const { send, bodies } = scripted({
      collection: { id: ID, name: "c" },
      get: () => (left-- > 0 ? new ChromadbError("byte-budget-refusal", "large") : sampled({ k: 1 })),
    });
    const detail = await describeOne(send, ["d", "c"]);
    expect(detail).toMatchObject({ path: ["d", "c"], indexes: [], foreignKeys: [] });
    expect(bodies().slice(1)).toEqual([50, 12, 3].map((limit) => ({ include: ["metadatas", "uris"], limit })));
    const large = scripted({ get: new ChromadbError("byte-budget-refusal", "large") });
    await expect(describeOne(large.send, ["d", "c"])).rejects.toThrow("large");
  });

  test("a collection that is not there, and an answer that is none, are failures", async () => {
    const gone = scripted({
      collection: refused(404, "NotFoundError", "x", { route: "collection", database: "d", collection: "c" }),
    });
    await expect(describeOne(gone.send, ["d", "c"])).rejects.toThrow('The database "d" has no collection named "c".');
    await expect(describeOne(scripted({ collection: [] }).send, ["d", "c"])).rejects.toThrow("not one of Chroma");
    await expect(describeOne(scripted({ collection: { id: ID } }).send, ["d", "c"])).rejects.toThrow();
  });
});

describe("the columns of a whole database", () => {
  test("are read of the first collections, a few at a time, and say so", async () => {
    let out = 0;
    let most = 0;
    const { send, routes } = scripted({
      collections: numbered(130),
      get: async () => {
        out += 1;
        most = Math.max(most, out);
        await Bun.sleep(0);
        out -= 1;
        return sampled({ k: 1 });
      },
    });
    const { details, truncated } = await describeAll(send, { container: ["d"] });
    expect(details).toHaveLength(100);
    expect(details[1]?.path).toEqual(["d", "n1"]);
    expect(truncated).toEqual({ limit: 100, reason: "The first 100 collections of this database are described." });
    expect(routes()).toHaveLength(101);
    expect(most).toBe(4);
    const asked = await describeAll(send, { container: ["d"], limit: 2 });
    expect([asked.details.length, asked.truncated?.limit]).toEqual([2, 2]);
  });

  test("a failure ends the call, and no further collection is asked for", async () => {
    let at = 0;
    const { send, routes } = scripted({
      collections: numbered(100),
      get: async () => {
        at += 1;
        if (at === 1) return refused(500, "InternalError", "broken");
        await Bun.sleep(5);
        return sampled();
      },
    });
    await expect(describeAll(send, { container: ["d"] })).rejects.toThrow("broken");
    await Bun.sleep(30);
    expect(routes().filter((route) => route === "get")).toHaveLength(4);
  });

  test("a collection this sign-in may not read is left out, and all of them are a refusal", async () => {
    let at = 0;
    const some = scripted({ collections: named("a", "b"), get: () => (at++ === 0 ? NOT_ALLOWED() : sampled()) });
    const { details } = await describeAll(some.send, { container: ["d"] });
    expect(details.map(({ path }) => path[1])).toEqual(["b"]);
    const none = scripted({ collections: named("a", "b"), get: NOT_ALLOWED() });
    await expect(describeAll(none.send, { container: ["d"] })).rejects.toMatchObject({ kind: "permission" });
  });

  test("a collection removed after the list is left out, and another failure is one", async () => {
    let at = 0;
    const second = (error: unknown) => () => (at++ === 1 ? error : sampled());
    const gone = refused(404, "NotFoundError", "x", { route: "get", database: "d", id: ID });
    const { details, truncated } = await describeAll(
      scripted({ collections: named("a", "b", "c"), get: second(gone) }).send,
      { container: ["d"] },
    );
    expect([details.map(({ path }) => path[1]), truncated]).toEqual([["a", "c"], undefined]);
    at = 0;
    const broken = scripted({ collections: named("a", "b"), get: second(refused(500, "InternalError", "broken")) });
    await expect(describeAll(broken.send, { container: ["d"] })).rejects.toThrow("broken");
  });
});
