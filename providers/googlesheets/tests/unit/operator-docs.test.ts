/** What an operator reads before Studio is given a key, held against what the package does. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { API_HOST, SCOPE, TOKEN_HOST } from "../../src/operations";
import { readRequest } from "../../src/request";

const read = (file: string) => readFileSync(path.join(import.meta.dir, "..", "..", file), "utf8");
const document = read("docs/googlesheets.md");
const readme = read("README.md");

test("both documents open by saying that the package has not been run against Google Sheets", () => {
  // A service that was measured is a row with the day it was, and no version.
  const measured = manifest.compatibility.some(({ versions }) => (versions.kind as string) === "service");
  for (const text of [document, readme]) {
    const [, , first] = text.split("\n");
    expect(first === "This package has not been run against Google Sheets yet.").toBe(!measured);
  }
});

test("each field of the dialog is described", () => {
  const described = [...(document.split(/^## /m)[1] ?? "").matchAll(/^\| `(\w+)` \|/gm)].map((match) => match[1]);
  expect(described).toEqual(manifest.engines[0]!.connection.fields);
});

test("the hosts and the scope it names are the package's own, and no other host gets anything", () => {
  const hosts = [...document.matchAll(/^\| `([a-z0-9.]+\.com)` \|/gm)].map((match) => match[1]);
  expect(hosts).toEqual([TOKEN_HOST, API_HOST]);
  expect(document).toContain(SCOPE);
});

test("every request it shows is one the package reads", () => {
  const shown = [...document.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => match[1] as string);
  expect(shown).toHaveLength(4);
  for (const request of shown) expect(() => readRequest(request)).not.toThrow();
});

test("a number in the place of a date is explained, with the way to see the date", () => {
  expect(document).toContain("A number such as 46021 where a date is expected");
  expect(document).toContain('`"show": "text"`');
});

test("both say that the reads of a minute are shared", () => {
  expect(readme).toContain("60 reads a minute, which all connections with the same key share");
  expect(document).toContain("share the 60");
});
