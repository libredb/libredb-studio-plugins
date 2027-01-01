import { expect, test } from "bun:test";
import { configIn } from "../../src/catalog-config";

const of = (defaults: object, overrides: object = {}, more: object = {}) => configIn({ defaults, overrides, ...more });

test("nothing said is no prefix, the protocol's own separator, and views", () => {
  expect(of({})).toEqual({ prefix: undefined, separator: "%1F", listsViews: true });
});

test("an override stands over a default", () => {
  expect(of({ prefix: "a" }, { prefix: "b" }).prefix).toBe("b");
  expect(of({ prefix: "a" }, { prefix: null }).prefix).toBe("a");
});

test.each([
  ["main|lab", "main%7Clab"],
  ["main%7clab", "main%7Clab"],
  ["/catalogs/unity/", "catalogs/unity"],
  ["arn:aws:s3tables:us-east-1:1:bucket/a", "arn%3Aaws%3As3tables%3Aus-east-1%3A1%3Abucket/a"],
  ["a b\u00e9\u{1f600}", "a%20b%C3%A9%F0%9F%98%80"],
  ["100%", "100%25"],
  ["", undefined],
  ["/", undefined],
])("the prefix %j goes into a path as %j", (prefix, expected) => {
  expect(of({ prefix }).prefix).toBe(expected as string);
});

test.each([
  "..",
  "..%2F..%2Fa",
  "a%2f..",
  "a\\..\\b",
  "a/../b",
  "a/%2e%2E",
  "a/.%2e",
  ".",
  "a//b",
  "//a",
  7,
  {},
  "a".repeat(2_049),
  "\ud800",
])("the prefix %j is none of an Iceberg catalog", (prefix) => {
  expect(() => of({ prefix })).toThrow("The answer is not one of an Iceberg REST catalog.");
});

test.each([
  ["%1F", "%1F"],
  ["%2e", "%2E"],
  [".", "."],
  ["\u001f", "%1F"],
  ["::", "%3A%3A"],
])("the separator %j is written %j", (separator, expected) => {
  expect(of({}, { "namespace-separator": separator }).separator).toBe(expected);
});

test.each(["", "/", "abcd", "%FF", "\ud800", 1])("the separator %j is none", (separator) => {
  expect(() => of({ "namespace-separator": separator })).toThrow("Iceberg REST catalog");
});

test("views are listed unless the catalog names its routes without them", () => {
  expect(of({}, {}, { endpoints: ["GET /v1/{prefix}/namespaces"] }).listsViews).toBe(false);
  expect(of({}, {}, { endpoints: ["GET /v1/{prefix}/namespaces/{namespace}/views"] }).listsViews).toBe(true);
});

test("an address or a credential of the configuration reaches nothing", () => {
  const read = of(
    { uri: "http://elsewhere.example", token: "planted" },
    { "oauth2-server-uri": "http://else.example" },
  );
  expect(Object.keys(read)).toEqual(["prefix", "separator", "listsViews"]);
  expect(JSON.stringify(read)).not.toMatch(/else|planted/);
});

test.each([[null], [[]], ["text"], [{}], [{ defaults: [] }], [{ Version: "1" }]])("%j is no configuration", (body) => {
  expect(() => configIn(body)).toThrow("Iceberg REST catalog");
});
