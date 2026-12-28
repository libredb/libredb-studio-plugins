/** Every request the package can send, by its method and its address, and the names that never become a path. */
import { describe, expect, test } from "bun:test";
import { CouchdbError } from "../../src/errors";
import {
  COUCHDB_ROUTES,
  type CouchRequest,
  refusesDatabaseName,
  refusesPathName,
  type RouteName,
  routeOf,
  targetOf,
} from "../../src/routes";

const written = (request: CouchRequest): string => {
  const { path, params } = targetOf(request);
  return `${routeOf(request.route).method} ${path}${params === undefined ? "" : `?${params}`}`;
};
const db = "shop";
const partition = "s1";

const TARGETS: readonly (readonly [CouchRequest, string])[] = [
  [{ route: "root" }, "GET /"],
  [{ route: "session" }, "GET /_session"],
  [{ route: "up" }, "GET /_up"],
  [{ route: "databases" }, "GET /_all_dbs?limit=10001"],
  [{ route: "databaseInfos" }, "POST /_dbs_info"],
  [{ route: "database", db }, "GET /shop"],
  [{ route: "security", db }, "GET /shop/_security"],
  [{ route: "indexes", db }, "GET /shop/_index"],
  [{ route: "designs", db }, "GET /shop/_design_docs?include_docs=true&limit=1001"],
  [{ route: "find", db }, "POST /shop/_find"],
  [{ route: "find", db, partition }, "POST /shop/_partition/s1/_find"],
  [{ route: "explain", db }, "POST /shop/_explain"],
  [{ route: "explain", db, partition }, "POST /shop/_partition/s1/_explain"],
  [{ route: "allDocs", db }, "POST /shop/_all_docs"],
  [{ route: "allDocs", db, partition }, "POST /shop/_partition/s1/_all_docs"],
  [{ route: "view", db, design: "main", view: "v" }, "POST /shop/_design/main/_view/v"],
  [{ route: "view", db, design: "main", view: "v", partition }, "POST /shop/_partition/s1/_design/main/_view/v"],
  [{ route: "revisions", db }, "POST /shop/_bulk_get"],
  [{ route: "write", db }, "POST /shop/_bulk_docs"],
  [{ route: "system" }, "GET /_node/_local/_system"],
  [{ route: "membership" }, "GET /_membership"],
  [{ route: "tasks" }, "GET /_active_tasks"],
];

test("each route has one method and one address", () => {
  for (const [request, target] of TARGETS) expect(written(request)).toBe(target);
  expect(new Set(TARGETS.map(([{ route }]) => route))).toEqual(new Set(Object.keys(COUCHDB_ROUTES) as RouteName[]));
});

test("one route writes", () => {
  const writing = (Object.keys(COUCHDB_ROUTES) as RouteName[]).filter((name) => routeOf(name).writes);
  expect(writing).toEqual(["write"]);
});

test("a name is one encoded part of the path", () => {
  expect(written({ route: "database", db: "a/b+c(d)$-_9" })).toBe("GET /a%2Fb%2Bc(d)%24-_9");
  expect(written({ route: "view", db, design: "a/b", view: "q?#%", partition: "x/../y" })).toBe(
    "POST /shop/_partition/x%2F..%2Fy/_design/a%2Fb/_view/q%3F%23%25",
  );
});

describe("a database that is not opened", () => {
  test.each(["_users", "_replicator", "team/_replicator", "team/_users", "a/_b/c"])("%s is CouchDB's own", (name) => {
    expect(refusesDatabaseName(name)).toBe(
      `"${name}" is one of CouchDB's own databases, which hold password hashes and the passwords of replications: they are not opened here. Nothing was sent.`,
    );
  });

  test.each(["..", "a%2Fb", "A", "a?b", "a#b", "", "1a", "a b", "a\u202eb", "/a", "a\n", "x".repeat(256)])(
    "%j is no name",
    (name) => {
      expect(refusesDatabaseName(name)).toEndWith(
        "is not the name of a database: lower case letters, digits and _ $ ( ) + - /, starting with a letter. Nothing was sent.",
      );
      expect(() => targetOf({ route: "database", db: name })).toThrow(CouchdbError);
    },
  );

  test("ordinary names are taken", () => {
    for (const name of ["a", "shop", "a_b", "team/shop", "a_/b", "x".repeat(255)]) {
      expect(refusesDatabaseName(name)).toBeUndefined();
    }
  });

  test("a sentence shows a name in quotes, cut and without a character that is drawn as nothing", () => {
    expect(refusesDatabaseName("a\u202eb")).toStartWith('"a\\u202eb" is not');
    expect(refusesDatabaseName("X".repeat(300))).toStartWith(`"${"X".repeat(64)}..." is not`);
  });
});

describe("a design, a view and a partition", () => {
  test.each(["", ".", "..", "a\u0000b", "a\nb", "a\ud800", "x".repeat(1_001)])("%j is no name", (name) => {
    for (const what of ["design", "view", "partition"] as const) {
      expect(refusesPathName(what, name)).toStartWith(`${what} is a name of 1 to 1,000 characters`);
      const request = { route: "view", db, design: "d", view: "v", [what]: name } as const;
      expect(() => targetOf(request)).toThrow("Nothing was sent.");
    }
  });

  test("a design is named without the prefix of its id", () => {
    expect(refusesPathName("design", "_design/main")).toBe("design is the name after _design/. Nothing was sent.");
    expect(refusesPathName("view", "_design/main")).toBeUndefined();
    expect(refusesPathName("design", "...")).toBeUndefined();
  });
});

test("a route asked with the names of another is a defect", () => {
  const wrong: CouchRequest[] = [
    { route: "database" },
    { route: "root", db },
    { route: "write", db, partition },
    { route: "find", db, view: "v" },
    { route: "view", db, design: "d" },
  ];
  for (const request of wrong) expect(() => targetOf(request)).toThrow("was asked with the names of another");
});
