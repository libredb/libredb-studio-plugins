/** Every request the package can send, by its method and its address, and the names that never become a path. */
import { describe, expect, test } from "bun:test";
import { ChromadbError } from "../../src/errors";
import {
  CHROMADB_ROUTES,
  type ChromaRequest,
  collectionIdOf,
  refusesName,
  type RouteName,
  routeOf,
  shownName,
  targetOf,
} from "../../src/routes";
import { ID as id } from "../helpers/fake-server";

const written = (request: ChromaRequest, tenant = "t"): string => {
  const { path, params } = targetOf(tenant, request);
  return `${routeOf(request.route).method} ${path}${params === undefined ? "" : `?${params}`}`;
};
const database = "d";
const IN = "/api/v2/tenants/t/databases/d";

const TARGETS: readonly (readonly [ChromaRequest, string])[] = [
  [{ route: "version" }, "GET /api/v2/version"],
  [{ route: "healthcheck" }, "GET /api/v2/healthcheck"],
  [{ route: "databases" }, "GET /api/v2/tenants/t/databases?limit=1001"],
  [{ route: "database", database }, `GET ${IN}`],
  [{ route: "collections", database }, `GET ${IN}/collections?limit=5001`],
  [{ route: "collectionsCount", database }, `GET ${IN}/collections_count`],
  [{ route: "collection", database, collection: "docs" }, `GET ${IN}/collections/docs`],
  [{ route: "get", database, id }, `POST ${IN}/collections/${id}/get`],
  [{ route: "query", database, id }, `POST ${IN}/collections/${id}/query`],
  [{ route: "count", database, id }, `GET ${IN}/collections/${id}/count`],
  [{ route: "add", database, id }, `POST ${IN}/collections/${id}/add`],
  [{ route: "update", database, id }, `POST ${IN}/collections/${id}/update`],
  [{ route: "upsert", database, id }, `POST ${IN}/collections/${id}/upsert`],
  [{ route: "delete", database, id }, `POST ${IN}/collections/${id}/delete`],
];

test("each route has one method and one address", () => {
  for (const [request, target] of TARGETS) expect(written(request)).toBe(target);
  expect(TARGETS.map(([{ route }]) => route)).toEqual(Object.keys(CHROMADB_ROUTES) as RouteName[]);
});

test("four routes write", () => {
  const writing = (Object.keys(CHROMADB_ROUTES) as RouteName[]).filter((name) => routeOf(name).writes);
  expect(writing).toEqual(["add", "update", "upsert", "delete"]);
});

describe("a name", () => {
  test.each([
    ["a/b", "a%2Fb"],
    ["a%2Fb", "a%252Fb"],
    ["a?b", "a%3Fb"],
    ["a#b", "a%23b"],
    ["a b\u00e9%", "a%20b%C3%A9%25"],
    ["...", "..."],
  ])("%s is one encoded part of the path", (name, part) => {
    const request = { route: "collection", database: name, collection: name } as const;
    expect(written(request, name)).toBe(`GET /api/v2/tenants/${part}/databases/${part}/collections/${part}`);
  });

  test.each(["", ".", "..", "a\u0000b", "a\nb", "a\ud800", "x".repeat(1_001)])("%j is none", (name) => {
    expect(refusesName("collection", name)).toBe(
      "collection must be a name of 1 to 1,000 characters without control characters, and not one or two dots alone. Nothing was sent.",
    );
    const collection = { route: "collection", database, collection: "docs" } as const;
    expect(() => targetOf(name, collection)).toThrow(ChromadbError);
    expect(() => targetOf("t", { ...collection, database: name })).toThrow("database must be a name");
    expect(() => targetOf("t", { ...collection, collection: name })).toThrow("collection must be a name");
  });

  test("is shown in quotes, cut and without a character that is drawn as nothing", () => {
    expect(shownName("a\u202eb")).toBe('"a\\u202eb"');
    expect(shownName("X".repeat(300))).toBe(`"${"X".repeat(64)}..."`);
  });
});

test.each([undefined, 1, "", "docs", "../x", `${id}/..`, `${id}\n`, id.toUpperCase(), `{${id}}`])(
  "an answer's id that is no UUID never becomes a path: %j",
  (other) => {
    expect(() => collectionIdOf(other)).toThrow("The answer is not one of Chroma.");
    if (typeof other === "string") expect(() => targetOf("t", { route: "get", database, id: other })).toThrow();
  },
);

test("a route asked with the names of another is a defect", () => {
  const wrong: ChromaRequest[] = [
    { route: "database" },
    { route: "version", database },
    { route: "collection", database },
    { route: "get", database },
    { route: "get", database, id, collection: "docs" },
    { route: "collections", database, id },
  ];
  for (const request of wrong) expect(() => targetOf("t", request)).toThrow("was asked with the names of another");
});
