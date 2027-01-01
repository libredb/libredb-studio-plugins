/** What is taken of a table, a view and a namespace: the members that are named, and no storage key wherever it stands. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseExact } from "@libredb/provider-sdk/values";
import { bringsKeys, identifiersIn, namespaceIn, namespacesIn, tableIn, viewIn } from "../../src/answers";
import { table, view } from "../helpers/metadata";

/** Every name under which Iceberg's own code, or a catalog's, keeps a credential or signs with one. */
const SECRET_NAMES = readFileSync(path.join(import.meta.dir, "../fixtures/secret-names.txt"), "utf8")
  .split("\n")
  .filter((line) => line !== "");

const PLANTED = "planted-word";

/** `value` with a planted word under `name`, and under one the package does not know, in every object of it. */
function planted(value: unknown, name: string): unknown {
  if (Array.isArray(value)) return value.map((each) => planted(each, name));
  if (typeof value !== "object" || value === null) return value;
  return {
    ...Object.fromEntries(Object.entries(value).map(([own, member]) => [own, planted(member, name)])),
    [name]: PLANTED,
    "a-new-member": { deep: [PLANTED] },
  };
}

test("the names of credentials are read", () => {
  expect(SECRET_NAMES.length).toBeGreaterThan(150);
  expect(SECRET_NAMES).toContain("s3.secret-access-key");
});

test("no planted word passes, under any name of a credential, in any object of an answer", () => {
  const refs = { main: { "snapshot-id": 1_001, type: "branch" } };
  // The names of refs are the table's own, so none is planted there.
  const bodies = {
    table: (name: string) => {
      const body = planted(table(2), name) as { metadata: Record<string, unknown> };
      return tableIn({ ...body, metadata: { ...body.metadata, refs } });
    },
    view: (name: string) => viewIn(planted(view(), name)),
    namespace: (name: string) => namespaceIn(planted({ namespace: ["shop"], properties: { owner: "ada" } }, name)),
  };
  for (const name of SECRET_NAMES) {
    for (const [of, read] of Object.entries(bodies)) {
      expect([of, name, JSON.stringify(read(name)).includes(PLANTED)]).toEqual([of, name, false]);
    }
  }
});

test("a table keeps what is named, with every digit", () => {
  const text = JSON.stringify(table(1)).replaceAll("1000,", "9007199254740993,");
  const { metadata, ...rest } = tableIn(parseExact(text));
  expect(rest).toEqual({ "metadata-location": "s3://lake/shop/orders/metadata/v3.json" });
  expect(Object.keys(metadata)).not.toContain("statistics");
  expect(Object.keys(metadata)).not.toContain("last-updated-ms");
  expect(metadata.snapshots?.[0]?.["snapshot-id"]).toMatchObject({ rawJSON: "9007199254740993" });
  expect(metadata.properties).toEqual({ owner: "ada", "write.format.default": "parquet", comment: "the orders" });
});

test("a member that is null is absent, and one of another form is no answer of a catalog", () => {
  expect(tableIn({ metadata: { location: null, snapshots: null } })).toEqual({ metadata: {} });
  for (const body of [
    null,
    [],
    {},
    { metadata: [] },
    { metadata: { location: 1 } },
    { metadata: { snapshots: [{}] } },
    { metadata: { "format-version": "2" } },
    { metadata: { schemas: [{ fields: [{ name: "a", type: { type: "set" } }] }] } },
    { metadata: { schemas: [{ fields: [{ name: "a", type: { type: "list" } }] }] } },
    { metadata: { refs: [] } },
  ]) {
    expect(() => tableIn(body)).toThrow("The answer is not one of an Iceberg REST catalog.");
  }
});

test("a location with a signature or a password is withheld, wherever it stands", () => {
  const signed = "https://lake.example/x?X-Amz-Signature=planted-word";
  const { metadata, ...rest } = tableIn({
    "metadata-location": signed,
    metadata: {
      location: "s3://key:planted-word@lake/x",
      snapshots: [{ "snapshot-id": 1, "manifest-list": `${signed}#x` }],
      properties: { "write.data.path": signed },
    },
  });
  expect(JSON.stringify([metadata, rest])).not.toContain("planted");
  expect(metadata.location).toBe("(withheld)");
});

test("a property's name is cut where it is long, and no two become one", () => {
  const long = "x".repeat(300);
  const names = Object.keys(namespaceIn({ properties: { [`${long}a`]: "1", [`${long}b`]: "2", owner: "ada" } }) ?? {});
  expect(names).toEqual([`${"x".repeat(255)}... (property 1)`, `${"x".repeat(255)}... (property 2)`, "owner"]);
  expect(namespaceIn({ properties: {} })).toEqual({});
  // The protocol's word for a catalog that keeps none.
  expect(namespaceIn({ properties: null })).toBeUndefined();
});

test("the addresses of a view are held to the rule of a location", () => {
  const body = {
    "metadata-location": "s3://lake/v1.json?sig=planted",
    metadata: { location: "s3://key:planted@lake/v" },
  };
  expect(viewIn(body)).toEqual({ "metadata-location": "(withheld)", metadata: { location: "(withheld)" } });
});

describe("a list", () => {
  test("has its names and the token of the next page", () => {
    expect(namespacesIn({ namespaces: [["a"], ["a", "b"]], "next-page-token": "t" })).toEqual({
      names: [["a"], ["a", "b"]],
      next: "t",
    });
    for (const last of [{}, { "next-page-token": null }, { "next-page-token": "" }]) {
      expect(identifiersIn({ identifiers: [{ namespace: ["a"], name: "b" }], ...last })).toEqual({
        names: [["b"]],
        next: undefined,
      });
    }
  });

  test.each([[{}], [[]], [{ namespaces: ["a"] }], [{ namespaces: [], "next-page-token": 3 }]])(
    "of another form is no answer of a catalog: %j",
    (body) => {
      expect(() => namespacesIn(body)).toThrow("not one of an Iceberg REST catalog");
    },
  );
  test("without names is none", () => {
    expect(() => identifiersIn({ identifiers: [{ namespace: ["a"] }] })).toThrow("not one of an Iceberg REST catalog");
  });
});

test("whether a table came with a key is said without the key", () => {
  expect(bringsKeys(table(1))).toBe(false);
  expect(bringsKeys({ config: { "s3.region": "here", "client.region": "here", "s3.access-key-id": "id" } })).toBe(
    false,
  );
  for (const config of [
    { "s3.secret-access-key": PLANTED },
    { "s3.session-token": PLANTED },
    { "adls.sas-token.account.dfs.core.windows.net": PLANTED },
    { "gcs.oauth2.token": PLANTED },
    { "adls.connection-string.account": PLANTED },
  ]) {
    expect(bringsKeys({ config })).toBe(true);
    expect(bringsKeys({ "storage-credentials": [{ prefix: "s3://a", config }] })).toBe(true);
  }
  expect(bringsKeys({ config: { "s3.secret-access-key": "" } })).toBe(false);
});
