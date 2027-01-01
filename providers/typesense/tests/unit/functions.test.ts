/** The requests Studio writes for an object of the tree: that the editor takes each, whatever the names are. */
import { describe, expect, test } from "bun:test";
import { typesenseSelect, typesenseTable } from "../../src/functions";
import { readRequest, type SearchRequest } from "../../src/request";

const column = (name: string, type = "string") => ({ name, type });
const read = (text: string) => {
  const request = readRequest(text);
  if ("refusal" in request) throw new Error(request.refusal);
  return request as SearchRequest;
};

test("a click reads fifty documents with no curation in the way", () => {
  expect(typesenseTable(["books"])).toBe(
    '{"search": {"collection": "books", "q": "*", "enable_curations": false, "limit": 50}}',
  );
  expect(typesenseSelect(["books"])).toBe(typesenseTable(["books"]));
});

test("vectors and images are left out by name, and the rest is named to be taken out", () => {
  const columns = [
    column("id"),
    column("v", "float[384], embedded by ts/e5"),
    column("prices", "float[]"),
    column("photo", "image"),
    column("title"),
  ];
  expect(read(typesenseTable(["books"], columns)).body.exclude_fields).toBe("v,photo");
  expect(read(typesenseSelect(["books"], columns)).body.include_fields).toBe("id,prices,title");
});

test("twenty fields at most are named, and none a list would read as something else", () => {
  const columns = Array.from({ length: 30 }, (_, at) => column(`f${at}`));
  expect(String(read(typesenseSelect(["b"], columns)).body.include_fields).split(",")).toHaveLength(20);
  const odd = ["a,b", "$x", "a b", "a*", "f(x)", "plain.name"].map((name) => column(name));
  expect(read(typesenseSelect(["b"], odd)).body.include_fields).toBe("plain.name");
  const large = ["a,b", "v"].map((name) => column(name, "float[3]"));
  expect(read(typesenseTable(["b"], large)).body.exclude_fields).toBe("v");
  expect(typesenseSelect(["b"], large)).toBe(typesenseTable(["b"], large));
});

describe("any name", () => {
  test.each(['a"b', "a\\b", "a/b c", "..", "\u202ex", "{}", "$&", "\u015feker"])("%j reads as itself", (name) => {
    for (const text of [typesenseTable([name]), typesenseSelect([name], [column("x")])]) {
      expect(read(text)).toMatchObject({ collection: name, limit: 50 });
      expect(text).not.toContain("\u202e");
    }
  });
});
