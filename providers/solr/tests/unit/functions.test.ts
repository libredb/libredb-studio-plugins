/** The requests Studio writes for an object of the tree: each is one the editor sends. */
import { expect, test } from "bun:test";
import { solrSelect, solrTable } from "../../src/functions";
import { readRequest } from "../../src/request";

const columns = (...names: string[]) => names.map((name) => ({ name, type: "string" }));

test("a click reads fifty documents", () => {
  expect(solrTable(["products"])).toBe('{"query": {"collection": "products", "query": "*:*", "limit": 50}}');
});

test("Generate Query names up to twenty fields, none of the server's own and none a list would read otherwise", () => {
  expect(solrSelect(["products"], columns("id", "_version_", "tags all", "a.b", "price_d", "__proto__", "_a"))).toBe(`{
  "query": {
    "collection": "products",
    "query": "*:*",
    "fields": ["id", "price_d", "_a"],
    "limit": 50
  }
}`);
  const many = solrSelect(["products"], columns(...Array.from({ length: 30 }, (_, at) => `f${at}`)));
  expect(JSON.parse(many).query.fields).toHaveLength(20);
  expect(solrSelect(["products"], columns("a b"))).toBe(solrTable(["products"]));
  expect(solrSelect(["products"])).toBe(solrTable(["products"]));
});

test("each is a request the editor reads", () => {
  for (const text of [solrTable(["a.b-c"]), solrSelect(["a.b-c"], columns("id"))]) {
    expect(readRequest(text)).toMatchObject({ operation: "query", collection: "a.b-c", limit: 50 });
  }
  // A name no request can hold is refused with its reason, and stays one line.
  expect(solrTable(['a\u202e"b'])).toBe('{"query": {"collection": "a\\u202e\\"b", "query": "*:*", "limit": 50}}');
  expect(readRequest(solrTable(["a b"]))).toHaveProperty("refusal");
});
