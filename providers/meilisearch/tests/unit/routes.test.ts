/** Every request the package can send, by its method and its address, and the names that never become a path. */
import { expect, test } from "bun:test";
import {
  isIndexName,
  MEILISEARCH_ROUTES,
  type MeilisearchRequest,
  notAnIndexName,
  type RouteName,
  routeOf,
  targetOf,
} from "../../src/routes";

const written = (request: MeilisearchRequest): string => {
  const { path, params } = targetOf(request);
  return `${routeOf(request.route).method} ${path}${params.size === 0 ? "" : `?${params}`}`;
};
const index = "movies";

const TARGETS: readonly (readonly [MeilisearchRequest, string])[] = [
  [{ route: "health" }, "GET /health"],
  [{ route: "version" }, "GET /version"],
  [{ route: "indexes", params: { limit: "1" } }, "GET /indexes?limit=1"],
  [{ route: "index", index }, "GET /indexes/movies"],
  [{ route: "stats" }, "GET /stats"],
  [{ route: "indexStats", index }, "GET /indexes/movies/stats"],
  [{ route: "settings", index }, "GET /indexes/movies/settings"],
  [{ route: "pagination", index }, "GET /indexes/movies/settings/pagination"],
  [{ route: "faceting", index }, "GET /indexes/movies/settings/faceting"],
  [{ route: "fetch", index }, "POST /indexes/movies/documents/fetch"],
  [{ route: "search", index }, "POST /indexes/movies/search"],
  [{ route: "tasks", params: { statuses: "failed", limit: "20" } }, "GET /tasks?statuses=failed&limit=20"],
  [{ route: "task", task: 7 }, "GET /tasks/7"],
  [{ route: "add", index }, "POST /indexes/movies/documents"],
  [{ route: "update", index }, "PUT /indexes/movies/documents"],
  [{ route: "deleteIds", index }, "POST /indexes/movies/documents/delete-batch"],
  [{ route: "deleteFilter", index }, "POST /indexes/movies/documents/delete"],
  [{ route: "cancelTask", params: { uids: "7" } }, "POST /tasks/cancel?uids=7"],
];

test("each route has one method and one address", () => {
  for (const [request, target] of TARGETS) expect(written(request)).toBe(target);
  expect(TARGETS.map(([{ route }]) => route)).toEqual(Object.keys(MEILISEARCH_ROUTES) as RouteName[]);
});

test("five routes write, and a success of four is the acceptance of a task", () => {
  const names = Object.keys(MEILISEARCH_ROUTES) as RouteName[];
  expect(names.filter((name) => routeOf(name).writes)).toEqual([
    "add",
    "update",
    "deleteIds",
    "deleteFilter",
    "cancelTask",
  ]);
  expect(names.filter((name) => routeOf(name).status === 202)).toEqual(["add", "update", "deleteIds", "deleteFilter"]);
});

test.each(["", ".", "..", "a/b", "a%2Fb", "a b", "a?b", "a\n", "caf\u00e9", "x".repeat(401)])(
  "%j is the name of no index",
  (name) => {
    expect(isIndexName(name)).toBeFalse();
    expect(() => targetOf({ route: "index", index: name })).toThrow("is not the name of an index");
  },
);

test("a name that is none is shown short and without a character that is drawn as nothing", () => {
  expect(notAnIndexName("a\u202eb")).toBe(
    '"a\\u202eb" is not the name of an index: 1 to 400 letters, digits, hyphens and underscores. Nothing was sent.',
  );
  expect(notAnIndexName("/".repeat(300)).length).toBeLessThan(200);
  expect(isIndexName("x".repeat(400))).toBeTrue();
});

test("a route asked with the names of another is a defect", () => {
  const wrong: MeilisearchRequest[] = [
    { route: "index" },
    { route: "version", index },
    { route: "task" },
    { route: "tasks", task: 1 },
    { route: "task", task: -1 },
    { route: "task", task: 1.5 },
    { route: "cancelTask", params: { statuses: "enqueued" } },
    { route: "index", index, params: { limit: "1" } },
  ];
  for (const request of wrong) expect(() => targetOf(request)).toThrow();
});
