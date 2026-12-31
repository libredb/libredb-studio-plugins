/** What an operator reads before Studio is given a password, held to what the package does. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { cautionsOf } from "../../src/cautions";

const read = (file: string) => readFileSync(path.join(import.meta.dir, "..", "..", file), "utf8");
const document = read("docs/dremio.md");
const readme = read("README.md");

test("both say what was measured, as the manifest and Test Connection do", () => {
  const [measured] = manifest.compatibility;
  expect(manifest.compatibility).toHaveLength(1);
  for (const text of [document, readme])
    expect(text).toContain("been run against Dremio 26.0.5, the community edition");
  expect(JSON.stringify(measured)).toContain("26.0.5");
  expect(cautionsOf("26.0.5", false)).toEqual([]);
  expect(cautionsOf("26.1.0", false)[0]?.text).toContain("measured on 26.0.5");
});

test("each field of the dialog is described", () => {
  const described = [...(document.split(/^## /m)[1] ?? "").matchAll(/^\| `(\w+)` \|/gm)].map((match) => match[1]);
  expect(described).toEqual(manifest.engines[0]!.connection.fields);
});

test("what asks for confirmation is named", () => {
  const { confirmForms } = manifest.engines[0]!.sqlText.grammar;
  const [sentence = ""] = /^- `COPY INTO`.*$/m.exec(document) ?? [];
  for (const form of confirmForms) expect(sentence).toContain(form.join(" "));
});

test("nobody is told that a read-only connection is a guarantee", () => {
  expect(document).toContain("For a guarantee use a user of Dremio Enterprise who may only select.");
});
