/** The limits docs/saphana.md states for an operator are the package's own constants, and so is what it refuses. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { MAX_DESCRIBED, MAX_DESCRIBED_COLUMNS, MAX_LISTED, MAX_SCHEMAS } from "../../src/objects";
import { PARAMETERS_MAX_BYTES } from "../../src/parameters";
import {
  LOB_MAX_BYTES,
  MAX_ANSWER_COLUMNS,
  MAX_CATALOG_BYTES,
  MAX_CATALOG_VALUES,
  MAX_COLUMNS,
  MAX_FETCH_ROWS,
} from "../../src/result";
import { SERVER_TEXT_MAX_CHARACTERS, SERVER_TEXT_READ_BYTES } from "../../src/server-failure";
import { MAX_STATEMENT_SESSIONS, SESSION_WAIT_MS } from "../../src/sessions";
import { STATEMENT_MAX_BYTES } from "../../src/statement";
import { LOGIN_TIMEOUT_MS, MESSAGE_MAX_BYTES } from "../../src/transport";
import list from "../fixtures/functions.json" with { type: "json" };

const DOC = readFileSync(path.join(import.meta.dir, "..", "..", "docs", "saphana.md"), "utf8");

test("the document's table of limits states the package's constants", () => {
  const rows = DOC.matchAll(/^\| [^|]+ \| `(\d+)` \| `([A-Z_]+)` \|$/gm);
  expect(Object.fromEntries([...rows].map(([, value, name]) => [name, Number(value)]))).toEqual({
    MESSAGE_MAX_BYTES,
    MAX_CATALOG_BYTES,
    MAX_CATALOG_VALUES,
    STATEMENT_MAX_BYTES,
    PARAMETERS_MAX_BYTES,
    LOB_MAX_BYTES,
    MAX_COLUMNS,
    MAX_ANSWER_COLUMNS,
    MAX_FETCH_ROWS,
    MAX_SCHEMAS,
    MAX_LISTED,
    MAX_DESCRIBED,
    MAX_DESCRIBED_COLUMNS,
    MAX_STATEMENT_SESSIONS,
    SESSION_WAIT_MS,
    LOGIN_TIMEOUT_MS,
    SERVER_TEXT_MAX_CHARACTERS,
    SERVER_TEXT_READ_BYTES,
  });
});

test("the document names every function a read-only connection refuses", () => {
  const refused = Object.entries(list.functions).filter(([, side]) => side === "refused");
  expect(refused.filter(([name]) => !DOC.includes(`\`${name}\``))).toEqual([]);
});

test("the document names every way a query can change something that its text does not show", () => {
  for (const way of [
    "A function somebody made",
    "a view over such a function",
    "the result view of a procedure",
    "a synonym of",
  ]) {
    expect([way, DOC.includes(way)]).toEqual([way, true]);
  }
});
