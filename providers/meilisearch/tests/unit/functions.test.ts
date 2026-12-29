/** The requests Studio writes for an object of the tree: each is one the editor sends. */
import { expect, test } from "bun:test";
import { meilisearchSelect, meilisearchTable } from "../../src/functions";
import { readRequest } from "../../src/request";

const columns = (...names: string[]) => names.map((name) => ({ name, type: "string" }));

test("a click reads fifty documents", () => {
  expect(meilisearchTable(["movies"])).toBe('{"documents": {"index": "movies", "limit": 50}}');
});

test("Generate Query names up to twenty fields, and none a list would read otherwise", () => {
  expect(meilisearchSelect(["movies"], columns("id", "tags all", "a.b", "price", "*", "_geo"))).toBe(`{
  "documents": {
    "index": "movies",
    "fields": ["id", "price", "_geo"],
    "limit": 50
  }
}`);
  const many = meilisearchSelect(["movies"], columns(...Array.from({ length: 30 }, (_, at) => `f${at}`)));
  expect(JSON.parse(many).documents.fields).toHaveLength(20);
  expect(meilisearchSelect(["movies"], columns("a b"))).toBe(meilisearchTable(["movies"]));
  expect(meilisearchSelect(["movies"])).toBe(meilisearchTable(["movies"]));
});

test("each is a request the editor reads", () => {
  for (const text of [meilisearchTable(["a_b-c"]), meilisearchSelect(["a_b-c"], columns("id"))]) {
    expect(readRequest(text)).toMatchObject({ operation: "documents", index: "a_b-c", limit: 50 });
  }
  // A name no request can hold is refused with its reason, and stays one line.
  expect(meilisearchTable(['a\u202e"b'])).toBe('{"documents": {"index": "a\\u202e\\"b", "limit": 50}}');
  expect(readRequest(meilisearchTable(["a b"]))).toHaveProperty("refusal");
});
