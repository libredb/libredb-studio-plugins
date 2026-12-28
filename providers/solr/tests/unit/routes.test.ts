/** The closed table of routes: the text of each request, and what a name or a parameter may be. */
import { describe, expect, test } from "bun:test";
import { SolrError } from "../../src/errors";
import { isCollectionName, SOLR_ROUTES, type SolrRequest, targetOf } from "../../src/routes";

const text = (request: SolrRequest) => {
  const { path, params } = targetOf(request, 29_500);
  return `${path}?${params}`;
};
const name = "products";
const FORM = "wt=json&indent=false";

test.each<[SolrRequest, string]>([
  [{ route: "select", name }, `/products/select?${FORM}&echoParams=none&expandMacros=false&timeAllowed=29500`],
  [
    { route: "select", name, options: { canCancel: "true", queryUUID: "u" } },
    `/products/select?${FORM}&echoParams=none&expandMacros=false&timeAllowed=29500&canCancel=true&queryUUID=u`,
  ],
  [{ route: "update", name, options: { commit: "true" } }, `/products/update?${FORM}&echoParams=none&commit=true`],
  [{ route: "system" }, `/admin/info/system?${FORM}`],
  [{ route: "collections" }, `/admin/collections?${FORM}&action=LIST`],
  [{ route: "aliases" }, `/admin/collections?${FORM}&action=LISTALIASES`],
  [{ route: "collectionState", name }, `/admin/collections?${FORM}&action=CLUSTERSTATUS&collection=products`],
  [{ route: "liveNodes" }, `/admin/collections?${FORM}&action=CLUSTERSTATUS&includeAll=false&liveNodes=true`],
  [{ route: "collectionSize", name }, `/admin/collections?${FORM}&action=COLSTATUS&coreInfo=true&collection=products`],
  [{ route: "cores" }, `/admin/cores?${FORM}&action=STATUS&indexInfo=false`],
  [{ route: "coreSizes" }, `/admin/cores?${FORM}&action=STATUS`],
  [{ route: "coreStatus", name }, `/admin/cores?${FORM}&action=STATUS&core=products`],
  [{ route: "uniqueKey", name }, `/products/schema/uniquekey?${FORM}`],
  [{ route: "fields", name }, `/products/schema/fields?${FORM}&showDefaults=true`],
  [{ route: "schema", name }, `/products/schema?${FORM}`],
  [{ route: "indexFields", name }, `/products/admin/luke?${FORM}&numTerms=0&includeIndexFieldFlags=false`],
  [{ route: "cancel", name, options: { queryUUID: "u" } }, `/products/tasks/cancel?${FORM}&queryUUID=u`],
])("%j", (request, expected) => {
  expect(text(request)).toBe(expected);
});

test("one route writes, and it is the update", () => {
  const writing = Object.entries(SOLR_ROUTES).filter(([, route]) => "writes" in route);
  expect(writing.map(([route]) => route)).toEqual(["update"]);
});

describe("a name", () => {
  test.each(["products", "a.b-c_1", ".system", "_x", "9", "x".repeat(255)])("%s is one", (each) => {
    expect(isCollectionName(each)).toBeTrue();
  });

  test.each(["", ".", "..", "-a", "a/b", "a%2fb", "a,b", "a?b", "a#b", "a b", "a\\b", "\u00e9", "x".repeat(256)])(
    "%j is refused before a request exists",
    (each) => {
      expect(isCollectionName(each)).toBeFalse();
      expect(() => targetOf({ route: "select", name: each }, 1)).toThrow(SolrError);
      expect(() => targetOf({ route: "select", name: each }, 1)).toThrow("is not the name of a collection");
    },
  );
});

test("a parameter outside a route's row, or a name where none belongs, is a defect", () => {
  expect(() => targetOf({ route: "select", name, options: { shards: "x" } }, 1)).toThrow("takes no parameter shards");
  expect(() => targetOf({ route: "system", name }, 1)).toThrow("wrong name");
  expect(() => targetOf({ route: "select" }, 1)).toThrow("wrong name");
});
