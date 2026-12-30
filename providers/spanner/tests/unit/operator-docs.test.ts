/**
 * What an operator reads before Studio is given a key: that nobody has run the package against the service, each field
 * of the dialog, what a stop and a lost answer leave, what a read-only connection does not hold, and the bounds.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { KEEPALIVE_MS } from "../../src/client";
import { MAX_CELLS, MAX_COLUMNS } from "../../src/part-decoder";
import { MAX_AT_ONCE } from "../../src/weight";
import { MAX_RUNNING } from "../../src/runs";
import { MAX_STATEMENT } from "../../src/statement-kind";

const read = (file: string) => readFileSync(join(import.meta.dir, "../..", file), "utf8");
const document = read("docs/spanner.md");
const many = (count: number) => count.toLocaleString("en-US");

test.each(["README.md", "docs/spanner.md", "docs/spannerpg.md"])("%s opens by saying what was measured", (file) => {
  // A service that was measured is a row with the day it was, and no version.
  const measured = manifest.compatibility.some(({ versions }) => versions.kind === "service");
  const [, , first, second] = read(file).split("\n");
  expect(first === "This package has not been run against Google Cloud Spanner yet.").toBe(!measured);
  expect(second).toContain("Google's emulator 1.5.63");
});

test("the emulator is not named as a product an engine serves", () => {
  expect(manifest.compatibility.map(({ product }) => product)).toEqual(
    manifest.engines.map(({ displayName }) => displayName),
  );
});

describe.each(manifest.engines.map(({ id, connection }) => [id, connection.fields] as const))("%s", (id, fields) => {
  test("its document describes each field of the dialog", () => {
    const section = read(`docs/${id}.md`).split(/^## Connection fields$/m)[1] ?? "";
    const described = [...(section.split(/^## /m)[0] ?? "").matchAll(/^\| `(\w+)` \|/gm)].map((match) => match[1]);
    expect(described).toEqual([...fields]);
  });
});

test("the document says what is not known after a lost answer, and what read-only does not hold", () => {
  expect(document).toContain("the write may have been made: look before you run it again");
  expect(document).toContain("**What it does not hold:** a view can call a model or a remote function");
});

test("the numbers of the document are those of the source", () => {
  expect(document).toContain(`of at most ${many(MAX_STATEMENT)} characters`);
  expect(document).toContain(`| Statements at once on a connection | ${MAX_RUNNING} |`);
  expect(document).toContain(`| Columns of a result | ${many(MAX_COLUMNS)} |`);
  expect(document).toContain(`| Cells of a result, those inside lists too | ${many(MAX_CELLS)} |`);
  expect(document).toContain(`| ${MAX_AT_ONCE / 1_048_576} MiB in memory, two bytes for each character |`);
  expect(document).toContain(`every ${KEEPALIVE_MS / 1_000} seconds`);
});
