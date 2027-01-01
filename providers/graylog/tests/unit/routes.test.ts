/** The closed table of what may be asked. */
import { expect, test } from "bun:test";
import { GRAYLOG_ROUTES, targetOf } from "../../src/routes";

test("the table is these five addresses, each with its one method", () => {
  expect(Object.entries(GRAYLOG_ROUTES).map(([name, { path, method }]) => [name, method, path])).toEqual([
    ["search", "POST", "views/search/sync"],
    ["streams", "GET", "streams"],
    ["fields", "POST", "views/fields"],
    ["system", "GET", "system"],
    ["storage", "GET", "system/indexer/cluster/health"],
  ]);
  expect(Object.isFrozen(GRAYLOG_ROUTES)).toBeTrue();
});

test("none of them saves a search, stops one, exports, or reads what an administrator keeps", () => {
  for (const { path } of Object.values(GRAYLOG_ROUTES)) {
    expect(path).not.toMatch(/search$|cancel|export|inputs|users|token|index_sets|messages/);
  }
});

test("a request is its method, its path and its body as JSON", () => {
  expect(targetOf({ route: "system" })).toEqual({ method: "GET", path: "/api/system" });
  expect(targetOf({ route: "fields", body: { streams: ["a"] } })).toEqual({
    method: "POST",
    path: "/api/views/fields",
    body: '{"streams":["a"]}',
  });
});

test("a body where none goes, and none where one does, is a defect of the package", () => {
  expect(() => targetOf({ route: "streams", body: {} })).toThrow("asked with a wrong body");
  expect(() => targetOf({ route: "search" })).toThrow("asked with a wrong body");
});
