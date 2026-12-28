/** The tree's lists and descriptions: what each asks for, and what an answer that lacks something becomes. */
import { describe, expect, test } from "bun:test";
import { CouchdbError } from "../../src/errors";
import { countObjects, describeAll, describeOne, listContainers, listDatabases, listObjects } from "../../src/objects";
import { type CouchRequest, targetOf } from "../../src/routes";
import { captured, VERSIONS } from "../helpers/captures";
import { NO_ADMIN, NOT_ALLOWED, refused, Status, scripted } from "../helpers/scripted";

const designs = (...documents: object[]) => ({
  total_rows: documents.length,
  offset: 0,
  rows: documents.map((doc) => ({ id: (doc as { _id: string })._id, key: "", value: {}, doc })),
});
const map = "function (doc) {}";
const tooLarge = () => new CouchdbError("byte-budget-refusal", "too large");

describe("the databases", () => {
  test("are those a user may open, without CouchDB's own, in the server's order", async () => {
    const { send } = scripted({ databases: ["_replicator", "_users", "a", "a/_users", "a/b", "b"] });
    expect(await listContainers(send, undefined)).toEqual({
      containers: ["a", "a/b", "b"].map((name) => ({ path: [name], name, level: 0 })),
    });
  });

  test("are the connection's one, and nothing is asked", async () => {
    const { send, requests } = scripted({});
    expect(await listContainers(send, "shop")).toEqual({ containers: [{ path: ["shop"], name: "shop", level: 0 }] });
    expect(requests).toEqual([]);
  });

  test("a user who may not list them is told what to fill in, and another failure is one", async () => {
    expect(await listContainers(scripted({ databases: NO_ADMIN() }).send, undefined)).toEqual({
      containers: [],
      needsConfiguration: "fill in Database, since only a server administrator may list the databases",
    });
    const broken = scripted({ databases: refused(500, "error", "broken") });
    await expect(listContainers(broken.send, undefined)).rejects.toMatchObject({ kind: "database" });
  });

  test("more than 10,000 are refused, as many are listed, and a list of something else is not CouchDB's", async () => {
    const names = Array.from({ length: 10_001 }, (_, at) => `d${at}`);
    await expect(listDatabases(scripted({ databases: names }).send)).rejects.toThrow("more than 10,000 databases");
    expect(await listDatabases(scripted({ databases: names.slice(1) }).send)).toHaveLength(10_000);
    for (const odd of [{}, [1], () => null]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a failure names its own.
      await expect(listDatabases(scripted({ databases: odd }).send)).rejects.toMatchObject({ kind: "connection" });
    }
  });
});

describe.each(VERSIONS)("a database of CouchDB %s", (version) => {
  const { send } = scripted(
    Object.fromEntries(
      (["designs", "indexes", "find"] as const).map((route) => [
        route,
        (request: CouchRequest) => {
          const { path, params } = targetOf(request);
          const query = params === undefined ? "" : `?${params}`;
          const target = `${route === "find" ? "POST" : "GET"} ${path}${query}`;
          return JSON.stringify(captured(version, target, request.body).body);
        },
      ]),
    ),
  );

  test("holds its documents, its views and its design documents, those of Mango indexes too", async () => {
    expect(await countObjects(send, ["shop"])).toEqual({
      documents: { count: 1 },
      view: { count: 2 },
      design: { count: 2 },
    });
    expect(await listObjects(send, ["shop"], "documents")).toEqual([
      { path: ["shop", "_all_docs"], name: "_all_docs", kind: "documents" },
    ]);
    expect((await listObjects(send, ["shop"], "design")).map(({ name }) => name)).toEqual(["idx", "main"]);
  });

  test("a name with a slash is written so that its path is read back", async () => {
    const db = "a/b+c(d)$-_9";
    expect(await listObjects(send, [db], "view")).toEqual([
      { path: [db, "a%2Fb/v%2Fw"], name: "a/b/v/w", kind: "view" },
      { path: [db, "a%2Fb/id"], name: "a/b/id", kind: "view" },
      { path: [db, "a%2Fb/q?#%25"], name: "a/b/q?#%", kind: "view" },
    ]);
    expect(await listObjects(send, [db], "design")).toEqual([{ path: [db, "a%2Fb"], name: "a/b", kind: "design" }]);
  });

  test("its documents have the fields of the first 50, with the types seen, and its indexes", async () => {
    const { columns, indexes } = await describeOne(send, ["shop", "_all_docs"], "documents");
    expect(columns.map(({ name, type, nullable }) => [name, type, nullable])).toEqual([
      ["_id", "string", false],
      ["_rev", "string", false],
      ["type", "string", false],
      ["total", "number | string", true],
      ["note", "", true],
      ["name", "string", true],
      ["price", "number", true],
      ["tags", "array", true],
      ["stock", "object", true],
    ]);
    expect(columns.filter(({ isPrimary }) => isPrimary).map(({ name }) => name)).toEqual(["_id"]);
    expect(indexes).toEqual([{ name: "by-type", columns: ["type", "price"], unique: false }]);
  });

  test("one without a document has the two fields every document has", async () => {
    const { columns, indexes } = await describeOne(send, ["empty", "_all_docs"], "documents");
    expect(columns.map(({ name }) => name)).toEqual(["_id", "_rev"]);
    expect(indexes).toEqual([]);
  });
});

test("a sampled field with an empty name is called as in a result, and one with a very long name is left out", async () => {
  const docs = [{ _id: "a", _rev: "1-a", "": 1, "(No column name)": 2, ["n".repeat(1_001)]: 3 }];
  const { send } = scripted({ find: { docs, bookmark: "nil" }, indexes: { indexes: [] } });
  const { columns } = await describeOne(send, ["d", "_all_docs"], "documents");
  expect(columns.map(({ name }) => name)).toEqual(["_id", "_rev", "(No column name)", "(No column name) (2)"]);
});

describe("an answer that lacks something", () => {
  test("an odd design document or view is left out, and the others are listed", async () => {
    const { send } = scripted({
      designs: {
        rows: [
          { id: "_design/none", doc: null },
          { id: 1, doc: {} },
          { id: "other", doc: {} },
          { id: "_design/..", doc: {} },
          ...designs(
            { _id: "_design/a", views: null },
            { _id: "_design/b", views: [] },
            { _id: "_design/c", language: 7, views: { ok: { map }, none: null, odd: { map: {} }, "": { map } } },
            { _id: "_design/q", language: "query", views: { i: { map } } },
          ).rows,
        ],
      },
    });
    expect((await listObjects(send, ["d"], "view")).map(({ name }) => name)).toEqual(["c/ok"]);
    expect((await listObjects(send, ["d"], "design")).map(({ name }) => name)).toEqual(["a", "b", "c", "q"]);
  });

  test("a list that holds no object is not CouchDB's", async () => {
    for (const odd of [{ rows: [null] }, {}, () => null]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a failure names its own.
      await expect(listObjects(scripted({ designs: odd }).send, ["d"], "view")).rejects.toMatchObject({
        kind: "connection",
      });
    }
  });

  test("an index of another shape has the columns that can be read", async () => {
    const indexes = [
      { name: "a", type: "json", def: { fields: [{ x: "asc" }, "y", null] } },
      { name: "b", type: "text", def: null },
      { type: "json" },
    ];
    const { send } = scripted({ find: { docs: [] }, indexes: { indexes } });
    expect((await describeOne(send, ["d", "_all_docs"], "documents")).indexes).toEqual([
      { name: "a", columns: ["x"], unique: false },
      { name: "b", columns: [], unique: false },
    ]);
  });
});

describe("a right the user does not have", () => {
  test("leaves the count of the documents, and says why there is no other", async () => {
    const unavailable = { unavailable: expect.stringContaining("may not read the design documents") as unknown };
    const { send } = scripted({
      designs: (request: CouchRequest) => refused(403, "forbidden", "You are not allowed to access this db.", request),
    });
    expect(await countObjects(send, ["d"])).toMatchObject({
      documents: { count: 1 },
      view: unavailable,
      design: unavailable,
    });
    await expect(listObjects(send, ["d"], "view")).rejects.toMatchObject({ kind: "permission" });
  });

  test("to the indexes leaves the fields, and to the documents is the answer", async () => {
    const noIndexes = scripted({ find: { docs: [{ _id: "a", n: 1 }] }, indexes: NOT_ALLOWED() });
    const detail = await describeOne(noIndexes.send, ["d", "_all_docs"], "documents");
    expect(detail.columns.map(({ name }) => name)).toEqual(["_id", "_rev", "n"]);
    expect(detail.indexes).toEqual({ unavailable: expect.stringContaining("may not") as unknown as string });
    const nothing = scripted({ find: NOT_ALLOWED(), indexes: { indexes: [] } });
    await expect(describeOne(nothing.send, ["d", "_all_docs"], "documents")).rejects.toMatchObject({
      kind: "permission",
    });
  });
});

describe("the bounds", () => {
  test("more than 1,000 design documents are not counted and not listed, and as many are", async () => {
    const many = Array.from({ length: 1_001 }, (_, at) => ({ _id: `_design/d${at}`, views: { v: { map } } }));
    const { send } = scripted({ designs: designs(...many) });
    expect(await countObjects(send, ["d"])).toMatchObject({
      view: { unavailable: "This database has more than 1,000 design documents, more than the tree lists." },
    });
    await expect(listObjects(send, ["d"], "design")).rejects.toThrow("more than 1,000 design documents");
    const fits = scripted({ designs: designs(...many.slice(1)) });
    expect(await listObjects(fits.send, ["d"], "view")).toHaveLength(1_000);
    const { details, truncated } = await describeAll(fits.send, { container: ["d"], kind: "view" });
    expect([details.length, truncated]).toEqual([
      200,
      { limit: 200, reason: "The first 200 views of this database are described." },
    ]);
    expect(await describeAll(fits.send, { container: ["d"], kind: "view", limit: 1_000 })).not.toHaveProperty(
      "truncated",
    );
  });

  test("a sample that is too large is asked for again with fewer documents, and one alone is told", async () => {
    const some = scripted({
      find: ({ body = "" }) => ((JSON.parse(body) as { limit: number }).limit > 3 ? tooLarge() : { docs: [{ a: 1 }] }),
      indexes: { indexes: [] },
    });
    const { columns } = await describeOne(some.send, ["d", "_all_docs"], "documents");
    expect(columns.map(({ name }) => name)).toEqual(["_id", "_rev", "a"]);
    expect(some.requests.filter(({ route }) => route === "find").map(({ body }) => body)).toEqual(
      [50, 12, 3].map((limit) => JSON.stringify({ selector: {}, limit })),
    );
    const none = scripted({ find: tooLarge, indexes: { indexes: [] } });
    await expect(describeOne(none.send, ["d", "_all_docs"], "documents")).rejects.toThrow("too large");
  });

  test("a database has at most 1,000 fields here", async () => {
    const wide = Object.fromEntries(Array.from({ length: 1_500 }, (_, at) => [`f${at}`, at]));
    const { send } = scripted({ find: { docs: [wide, { f3: null }] }, indexes: { indexes: [] } });
    const { columns } = await describeOne(send, ["d", "_all_docs"], "documents");
    expect(columns).toHaveLength(1_000);
    expect(columns.find(({ name }) => name === "f3")).toMatchObject({ type: "number", nullable: true });
  });
});

test("a view has the three members of its rows, and nothing is asked", async () => {
  const { send, requests } = scripted({});
  const { columns } = await describeOne(send, ["d", "a/b"], "view");
  expect(columns.map(({ name }) => name)).toEqual(["id", "key", "value"]);
  expect(requests).toEqual([]);
});

test("every description of a database's documents is the one of the database", async () => {
  const { send } = scripted({ find: { docs: [] }, indexes: { indexes: [] } });
  const { details } = await describeAll(send, { container: ["d"], kind: "documents" });
  expect(details.map(({ path }) => path)).toEqual([["d", "_all_docs"]]);
});

test("a field named like a member every object has, and a number a double cannot hold, are read", async () => {
  const find = new Status(200, '{"docs":[{"constructor":9007199254740993,"__proto__":true}]}');
  const { send } = scripted({ find, indexes: { indexes: [] } });
  const { columns } = await describeOne(send, ["d", "_all_docs"], "documents");
  expect(columns.slice(2).map(({ name, type }) => [name, type])).toEqual([
    ["constructor", "number"],
    ["__proto__", "boolean"],
  ]);
});

test.each([[[]], [["d"]], [["d", "a", "b"]]])("a path of another length sends nothing: %j", async (path) => {
  const { send, requests } = scripted({});
  await expect(describeOne(send, path, "documents")).rejects.toMatchObject({ kind: "refused-before-send" });
  if (path.length !== 1) {
    await expect(listObjects(send, path, "view")).rejects.toMatchObject({ kind: "refused-before-send" });
  }
  expect(requests).toEqual([]);
});
