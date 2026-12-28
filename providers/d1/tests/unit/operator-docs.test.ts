/** The limits docs/d1.md states for an operator are the package's own constants. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ANSWER_MAX_PARTS } from "../../src/answer";
import { ANSWER_MAX_BYTES, ERROR_MAX_CHARACTERS } from "../../src/transport";

test("the document's table of limits states the package's constants", () => {
  const doc = readFileSync(path.join(import.meta.dir, "..", "..", "docs", "d1.md"), "utf8");
  const rows = doc.matchAll(/^\| [^|]+ \| `(\d+)`[^|]* \| `([A-Z_]+)` \|$/gm);
  expect(Object.fromEntries([...rows].map(([, value, name]) => [name, Number(value)]))).toEqual({
    ANSWER_MAX_BYTES,
    ANSWER_MAX_PARTS,
    ERROR_MAX_CHARACTERS,
  });
});
