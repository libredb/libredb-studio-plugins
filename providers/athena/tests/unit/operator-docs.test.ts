/**
 * What an operator reads before Studio is given a key: that nobody has run the package against Athena, that a read is
 * billed and written to S3, and a policy that allows each call the package makes.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { OPERATIONS, RIGHTS } from "../../src/operations";

const read = (file: string) => readFileSync(path.join(import.meta.dir, "..", "..", file), "utf8");
const document = read("docs/athena.md");
const readme = read("README.md");

test("both documents open by saying that the package has not been run against Athena", () => {
  // A service that was measured is a row with the day it was, and no version.
  const measured = manifest.compatibility.some(({ versions }) => versions.kind === "service");
  for (const text of [document, readme]) {
    const [, , first] = text.split("\n");
    expect(first === "This package has not been run against Amazon Athena yet.").toBe(!measured);
  }
});

test("no stand-in is named as a product the engine serves", () => {
  // Studio lists each product that is not the engine itself beside it, as one a user can connect to.
  expect(manifest.compatibility.map(({ product }) => product)).toEqual([manifest.engines[0]?.displayName]);
});

test("both say that a read-only connection writes its results to S3", () => {
  expect(readme).toContain("the result of a read on a read-only connection too");
  expect(document).toContain("**It does not keep Athena from writing the result to S3**");
});

test("the policy allows each call of the package and each right a refusal asks for", () => {
  const policy = JSON.parse(/```json\n([\s\S]*?)```/.exec(document)?.[1] ?? "") as {
    readonly Statement: readonly { readonly Action: string | readonly string[] }[];
  };
  const allowed = new Set(policy.Statement.flatMap(({ Action }) => Action));
  const needed = [
    ...OPERATIONS.map((operation) => `athena:${operation}`),
    ...Object.values(RIGHTS).flatMap((rights) => rights.match(/\b(?:athena|glue|s3):[A-Za-z]+/g) ?? []),
  ];
  expect(needed.length).toBeGreaterThan(OPERATIONS.length);
  expect(needed.filter((right) => !allowed.has(right))).toEqual([]);
  // A write anywhere but to the results is not among them.
  const writes = [...allowed].filter((right) =>
    /:(?:Put|Create|Delete|Update|Batch(?:Create|Delete|Update))/.test(right),
  );
  expect(writes).toEqual(["s3:PutObject"]);
});

test("each field of the dialog is described", () => {
  const described = [...(document.split(/^## /m)[1] ?? "").matchAll(/^\| `(\w+)` \|/gm)].map((match) => match[1]);
  expect(described).toEqual(manifest.engines[0]?.connection.fields);
});
