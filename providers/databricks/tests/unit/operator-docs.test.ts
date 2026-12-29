/**
 * What an operator reads before Studio is given a token: that nobody has run the package against Databricks, what
 * starts a warehouse, which hosts a token goes to, and no advice nobody has tried.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { READ_FUNCTIONS, REFUSED_FUNCTIONS } from "../../src/read-functions";
import { isDatabricksHost } from "../../src/workspace-host";

const read = (file: string) => readFileSync(path.join(import.meta.dir, "..", "..", file), "utf8");
const document = read("docs/databricks.md");
const readme = read("README.md");

test("both documents open by saying that the package has not been run against Databricks", () => {
  // A service that was measured is a row with the day it was, and no version.
  const measured = manifest.compatibility.some(({ versions }) => (versions.kind as string) === "service");
  for (const text of [document, readme]) {
    const [, , first] = text.split("\n");
    expect(first === "This package has not been run against Databricks yet.").toBe(!measured);
  }
});

test("the product is the service itself", () => {
  expect(manifest.compatibility.map(({ product }) => product)).toEqual([manifest.engines[0]!.displayName]);
});

test("both say what starts the warehouse, a click on a table among it", () => {
  expect(readme).toContain("a click on a table in Studio's tree included");
  expect(document).toContain("A click on a table or a view in the tree is a statement too");
});

test("each field of the dialog is described", () => {
  const described = [...(document.split(/^## /m)[1] ?? "").matchAll(/^\| `(\w+)` \|/gm)].map((match) => match[1]);
  expect(described).toEqual(manifest.engines[0]!.connection.fields);
});

test("the hosts it names are the ones the package takes", () => {
  const hosts = [...document.matchAll(/`(?:\*|<name>)(\.[a-z.]+)`/g)].map(([, suffix]) => `example${suffix}`);
  expect(hosts).toHaveLength(8);
  expect(hosts.filter((host) => !isDatabricksHost(host))).toEqual([]);
});

test("the count of the function reference is the one of the lists", () => {
  const { functions } = JSON.parse(read("tests/fixtures/documented/functions.json")) as { functions: string[] };
  expect(READ_FUNCTIONS.size + REFUSED_FUNCTIONS.size).toBe(functions.length);
  expect(document).toContain(`each of the ${functions.length} names`);
});

test("no user is told to narrow a personal access token to a scope nobody has tried", () => {
  for (const line of [...document.split("\n"), ...readme.split("\n")].filter((each) => each.includes("restricted"))) {
    expect(line).toMatch(/second token|whether a token/);
  }
});
