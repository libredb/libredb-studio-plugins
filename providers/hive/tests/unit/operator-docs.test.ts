/** The limits docs/hive.md and docs/impala.md state for an operator are the package's own constants. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { MAX_COLUMNS } from "../../src/columns";
import { MAX_DESCRIBED, MAX_LISTED } from "../../src/objects";
import { MAX_CATALOG_BYTES, MAX_FETCH_ROWS } from "../../src/operation";
import { LATE_SESSION_MS } from "../../src/session";
import { SERVER_TEXT_MAX_CHARACTERS, SERVER_TEXT_READ_CHARACTERS } from "../../src/server-failure";
import { IDLE_SESSION_MS, MAX_STATEMENT_SESSIONS, SESSION_WAIT_MS } from "../../src/sessions";
import { STATEMENT_MAX_BYTES } from "../../src/statement";
import { LOGIN_TIMEOUT_MS, MESSAGE_MAX_BYTES } from "../../src/transport";

test.each(["hive.md", "impala.md"])("the table of limits in docs/%s states the package's constants", (file) => {
  const doc = readFileSync(path.join(import.meta.dir, "..", "..", "docs", file), "utf8");
  const rows = doc.matchAll(/^\| [^|]+ \| `(\d+)` \| `([A-Z_]+)` \|$/gm);
  expect(Object.fromEntries([...rows].map(([, value, name]) => [name, Number(value)]))).toEqual({
    MESSAGE_MAX_BYTES,
    MAX_CATALOG_BYTES,
    STATEMENT_MAX_BYTES,
    MAX_COLUMNS,
    MAX_FETCH_ROWS,
    MAX_LISTED,
    MAX_DESCRIBED,
    MAX_STATEMENT_SESSIONS,
    SESSION_WAIT_MS,
    IDLE_SESSION_MS,
    LOGIN_TIMEOUT_MS,
    SERVER_TEXT_MAX_CHARACTERS,
    SERVER_TEXT_READ_CHARACTERS,
    LATE_SESSION_MS,
  });
});
