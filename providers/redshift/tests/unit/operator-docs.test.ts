/** The limits docs/redshift.md states for an operator are the package's own constants, and so is what it refuses. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CALL_MAX_BYTES } from "../../src/ask";
import { MAX_COLUMNS } from "../../src/columns";
import { FIRST_ANSWER_MS } from "../../src/dial";
import {
  MAX_CONTAINERS,
  MAX_DESCRIBED,
  MAX_DESCRIBED_COLUMNS,
  MAX_DESCRIBED_SINGLY,
  MAX_LISTED,
} from "../../src/objects";
import { SERVER_TEXT_MAX_CHARACTERS, SERVER_TEXT_READ_BYTES } from "../../src/server-failure";
import { ROW_MAX_BYTES } from "../../src/session";
import { IDLE_SESSION_MS, MAX_STATEMENT_SESSIONS, SESSION_WAIT_MS, SETTLE_MS } from "../../src/sessions";
import { STATEMENT_MAX_BYTES } from "../../src/statement";
import { MESSAGE_MAX_BYTES } from "../../src/wire";
import manifest from "../../libredb-provider.json" with { type: "json" };
import functions from "../fixtures/functions.json" with { type: "json" };

const PACKAGE = path.join(import.meta.dir, "..", "..");
const read = (...at: string[]) => readFileSync(path.join(PACKAGE, ...at), "utf8");
const DOC = read("docs", "redshift.md");

test("the document's table of limits states the package's constants", () => {
  const rows = DOC.matchAll(/^\| [^|]+ \| `(\d+)` \| `([A-Z_]+)` \|$/gm);
  expect(Object.fromEntries([...rows].map(([, value, name]) => [name, Number(value)]))).toEqual({
    MESSAGE_MAX_BYTES,
    ROW_MAX_BYTES,
    MAX_COLUMNS,
    CALL_MAX_BYTES,
    STATEMENT_MAX_BYTES,
    MAX_CONTAINERS,
    MAX_LISTED,
    MAX_DESCRIBED,
    MAX_DESCRIBED_COLUMNS,
    MAX_DESCRIBED_SINGLY,
    MAX_STATEMENT_SESSIONS,
    SESSION_WAIT_MS,
    IDLE_SESSION_MS,
    FIRST_ANSWER_MS,
    SETTLE_MS,
    SERVER_TEXT_MAX_CHARACTERS,
    SERVER_TEXT_READ_BYTES,
  });
});

test("the document names every function of AWS's reference that a read-only connection refuses", () => {
  const refused = Object.entries(functions).filter(([, { reads }]) => !reads);
  expect(refused.length).toBeGreaterThan(0);
  expect(refused.filter(([name]) => !DOC.includes(`\`${name}\``))).toEqual([]);
});

test("both documents say first that nobody ran the package against Redshift", () => {
  const sentence = "This package has not been run against Amazon Redshift yet.";
  for (const text of [DOC, read("README.md")]) expect(text.split("\n")[2]).toBe(sentence);
});

test("no stand-in is named as a product the engine serves", () => {
  // Studio lists each product that is not the engine itself beside it, as one a user can connect to.
  expect(manifest.compatibility.map(({ product }) => product)).toEqual([manifest.engines[0]?.displayName]);
});
