/** The closed table: what each route asks for, and which names can stand in an address. */
import { describe, expect, test } from "bun:test";
import { isAddressable, type RouteName, shownName, targetOf, TYPESENSE_ROUTES } from "../../src/routes";

const names = Object.keys(TYPESENSE_ROUTES) as RouteName[];

test("each route reads, and a POST is the search alone", () => {
  expect(names).toHaveLength(16);
  const posted = names.filter((name) => TYPESENSE_ROUTES[name].method !== "GET");
  expect(posted).toEqual(["search"]);
  // The health of a node is the one thing that is told without a key.
  expect(names.filter((name) => !("action" in TYPESENSE_ROUTES[name]))).toEqual(["health"]);
});

describe("a name in an address", () => {
  const pathOf = (name: string) => targetOf({ route: "synonyms", name }).path;

  test.each([
    ["a/b c", "/collections/a%2Fb%20c/synonyms"],
    ["a?b#c", "/collections/a%3Fb%23c/synonyms"],
    ["%2e%2e", "/collections/%252e%252e/synonyms"],
    ["..a", "/collections/..a/synonyms"],
    ["$&", "/collections/%24%26/synonyms"],
    ["{name}", "/collections/%7Bname%7D/synonyms"],
    ["\u015feker", "/collections/%C5%9Feker/synonyms"],
  ])("%j is one segment", (name, path) => {
    expect(isAddressable(name)).toBe(true);
    expect(pathOf(name)).toBe(path);
    expect(new URL(`http://x${path}`).pathname).toBe(path);
  });

  test.each(["", ".", "..", "\ud800"])("%j is refused before anything is sent", (name) => {
    expect(isAddressable(name)).toBe(false);
    expect(() => pathOf(name)).toThrow("cannot stand in an address. Read it in the editor. Nothing was sent.");
  });
});

test("the parameters are those of the route alone", () => {
  const { path, params } = targetOf({ route: "collections", params: { limit: "1", exclude_fields: "fields" } });
  expect(`${path}?${params}`).toBe("/collections?limit=1&exclude_fields=fields");
  expect(() => targetOf({ route: "keys", params: { limit: "1" } })).toThrow("takes no parameter limit");
  expect(() => targetOf({ route: "collection" })).toThrow("without a name");
});

test("a sentence shows a name in quotes, short and with what would be drawn as nothing written out", () => {
  expect(shownName("books")).toBe('"books"');
  expect(shownName("x".repeat(65))).toBe(`"${"x".repeat(64)}..."`);
  expect(shownName("a\u202eb")).not.toContain("\u202e");
});
