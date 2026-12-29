/** The requests the tree writes: that each is one the editor's reader takes, and what a name can do to its text. */
import { expect, test } from "bun:test";
import { chromadbSelect, chromadbTable } from "../../src/functions";
import { readRequest } from "../../src/request";

function requestOf(text: string) {
  const request = readRequest(text);
  if ("refusal" in request) throw new Error(`${request.refusal} ${text}`);
  return request;
}

test("a click reads the records, and a generated query everything of them", () => {
  const path = ["default_database", "docs"];
  expect(chromadbTable(path)).toBe('{"get": {"database": "default_database", "collection": "docs"}}');
  expect(chromadbSelect(path)).toBe(`{
  "get": {
    "database": "default_database",
    "collection": "docs",
    "include": ["documents", "metadatas", "embeddings"]
  }
}`);
});

test.each(['a"}}\\', "\u202e\u2028", "a/b", "__proto__", "{}"])("the name %j leads back to itself", (name) => {
  for (const text of [chromadbTable([name, name]), chromadbSelect([name, name])]) {
    expect(requestOf(text)).toMatchObject({ operation: "get", database: name, collection: name });
    expect(text).not.toMatch(/[\u2028\u202e]/);
  }
});
