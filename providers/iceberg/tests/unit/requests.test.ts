import { expect, test } from "bun:test";
import { type Catalog, encoded, ICEBERG_REQUESTS, type IcebergRequest, isAskable, targetOf } from "../../src/requests";

const PLAIN: Catalog = { prefix: undefined, separator: "%1F" };
const at = (request: IcebergRequest, catalog: Catalog = PLAIN, base = ""): string => {
  const { path, query } = targetOf(request, base, catalog);
  return query === "" ? path : `${path}?${query}`;
};
const page = { pageToken: "", pageSize: 1_000 };
const namespace = ["a b", "c/d"];

test("the table holds seven reads and no other request", () => {
  expect(Object.entries(ICEBERG_REQUESTS).map(([name, { method, does }]) => `${method} ${name}: ${does}`)).toEqual([
    "GET config: read the catalog's configuration",
    "GET namespaces: list namespaces",
    "GET namespace: read this namespace",
    "GET tables: list the tables of this namespace",
    "GET table: read this table",
    "GET views: list the views of this namespace",
    "GET view: read this view",
  ]);
  expect(Object.isFrozen(ICEBERG_REQUESTS)).toBe(true);
});

test.each<[IcebergRequest, string]>([
  [{ name: "config" }, "/v1/config"],
  [{ name: "config", warehouse: "s3://a b" }, "/v1/config?warehouse=s3%3A%2F%2Fa%20b"],
  [{ name: "namespaces", ...page }, "/v1/namespaces?pageToken=&pageSize=1000"],
  [{ name: "namespaces", parent: namespace, ...page }, "/v1/namespaces?parent=a%20b%1Fc%2Fd&pageToken=&pageSize=1000"],
  [{ name: "namespace", namespace }, "/v1/namespaces/a%20b%1Fc%2Fd"],
  [
    { name: "tables", namespace, pageToken: "a+/=", pageSize: 7 },
    "/v1/namespaces/a%20b%1Fc%2Fd/tables?pageToken=a%2B%2F%3D&pageSize=7",
  ],
  [
    { name: "table", namespace, table: "%2F", snapshots: "refs" },
    "/v1/namespaces/a%20b%1Fc%2Fd/tables/%252F?snapshots=refs",
  ],
  [{ name: "views", namespace, ...page }, "/v1/namespaces/a%20b%1Fc%2Fd/views?pageToken=&pageSize=1000"],
  [{ name: "view", namespace, view: "credentials" }, "/v1/namespaces/a%20b%1Fc%2Fd/views/credentials"],
])("%j", (request, expected) => {
  expect(at(request)).toBe(expected);
});

test("the prefix stands before every route but that of the configuration", () => {
  const catalog = { prefix: "main%7Clab", separator: "%2E" };
  expect(at({ name: "config" }, catalog, "/iceberg/dev%2Fx")).toBe("/iceberg/dev%2Fx/v1/config");
  expect(at({ name: "namespace", namespace: ["a", "b"] }, catalog, "/iceberg")).toBe(
    "/iceberg/v1/main%7Clab/namespaces/a%2Eb",
  );
});

test("a namespace that holds the separator itself is refused and not read as two", () => {
  const catalog = { prefix: undefined, separator: "%2E" };
  const ask = () => at({ name: "namespace", namespace: ["a.b"] }, catalog);
  expect(ask).toThrow(
    "This catalog joins the names of namespaces with ., so a namespace whose own name holds that cannot be asked for. Nothing was sent.",
  );
  expect(isAskable({ name: "namespace", namespace: ["a.b"] }, "", catalog)).toBe(false);
  expect(isAskable({ name: "namespace", namespace: ["a.b"] }, "", PLAIN)).toBe(true);
});

test.each([".", ".."])("the name %j is no segment of an address", (name) => {
  const sentence = `The name ${name} cannot stand in an address, where it is a step to another one. Nothing was sent.`;
  expect(() => at({ name: "namespace", namespace: [name] })).toThrow(sentence);
  expect(() => at({ name: "table", namespace: ["a"], table: name, snapshots: "all" })).toThrow(sentence);
  expect(() => at({ name: "view", namespace: ["a"], view: name })).toThrow(sentence);
  expect(at({ name: "namespace", namespace: ["a", name] })).toBe(`/v1/namespaces/a%1F${name}`);
});

test("a name without a character is no segment of an address", () => {
  const sentence = "A name without a character cannot stand in an address. Nothing was sent.";
  expect(() => at({ name: "namespace", namespace: [""] })).toThrow(sentence);
  expect(() => at({ name: "tables", namespace: ["a", ""], pageToken: "", pageSize: 1 })).toThrow(sentence);
  expect(() => at({ name: "namespaces", parent: [""], pageToken: "", pageSize: 1 })).toThrow(sentence);
  expect(() => at({ name: "table", namespace: ["a"], table: "", snapshots: "all" })).toThrow(sentence);
});

test("an address the transport cannot send is refused before it", () => {
  const long = Array(6).fill("\u4e2d".repeat(1_024)) as string[];
  expect(() => at({ name: "namespace", namespace: long })).toThrow(
    "This name is longer than an address can hold. Nothing was sent.",
  );
});

test("a name is encoded byte by byte", () => {
  expect(encoded("a-._~b é+\u{1f600}")).toBe("a-._~b%20%C3%A9%2B%F0%9F%98%80");
});
