/** The limits docs/cubrid.md states for an operator are the package's own constants, and so is what it refuses. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { MAX_FIELD_BYTES } from "../../src/connection-options";
import { STEP_TIMEOUT_MS } from "../../src/dial";
import { MAX_TABLES } from "../../src/monitoring";
import { MAX_DESCRIBED, MAX_DESCRIBED_COLUMNS, MAX_LISTED, MAX_OWNERS } from "../../src/objects";
import { PLAN_MAX_BYTES } from "../../src/plan";
import { refuseWrite } from "../../src/read-only";
import { LOB_MAX_BYTES, MAX_CATALOG_BYTES, MAX_CATALOG_VALUES } from "../../src/result";
import { SERVER_TEXT_MAX_CHARACTERS, SERVER_TEXT_READ_BYTES } from "../../src/server-failure";
import { COMMIT_TIMEOUT_MS, SIGN_IN_MAX_BYTES } from "../../src/session";
import { MAX_STATEMENT_SESSIONS, SESSION_WAIT_MS } from "../../src/sessions";
import { STATEMENT_MAX_BYTES } from "../../src/statement";
import { STOP_MS } from "../../src/stop";
import { ANSWER_MAX_BYTES } from "../../src/transport";

const DOC = readFileSync(path.join(import.meta.dir, "..", "..", "docs", "cubrid.md"), "utf8");

test("the document's table of limits states the package's constants", () => {
  const rows = DOC.matchAll(/^\| [^|]+ \| `(\d+)` \| `([A-Z_]+)` \|$/gm);
  expect(Object.fromEntries([...rows].map(([, value, name]) => [name, Number(value)]))).toEqual({
    ANSWER_MAX_BYTES,
    SIGN_IN_MAX_BYTES,
    MAX_CATALOG_BYTES,
    MAX_CATALOG_VALUES,
    STATEMENT_MAX_BYTES,
    LOB_MAX_BYTES,
    PLAN_MAX_BYTES,
    MAX_OWNERS,
    MAX_LISTED,
    MAX_DESCRIBED,
    MAX_DESCRIBED_COLUMNS,
    MAX_TABLES,
    MAX_FIELD_BYTES,
    MAX_STATEMENT_SESSIONS,
    SESSION_WAIT_MS,
    STEP_TIMEOUT_MS,
    STOP_MS,
    COMMIT_TIMEOUT_MS,
    SERVER_TEXT_MAX_CHARACTERS,
    SERVER_TEXT_READ_BYTES,
  });
});

test("the document names the first words a read-only connection sends, and no other", () => {
  const line = DOC.split("\n").find((each) => each.startsWith("First, the package reads")) ?? "";
  const words = [...line.matchAll(/`([A-Z]+)`/g)].map(([, word]) => word);
  expect(words).toEqual(["SELECT", "WITH", "VALUES", "VALUE", "SHOW", "DESC", "DESCRIBE", "EXPLAIN"]);
  for (const word of words) expect([word, refuseWrite(`${word} 1`)]).toEqual([word, undefined]);
});

test("what the document says a query is refused for is refused", () => {
  for (const [named, statement] of [
    ["`UPDATE`", "SELECT 1 FROM t FOR UPDATE"],
    ["`INTO`", "SELECT 1 INTO x FROM t"],
    ["`WITH INCREMENT`", "SELECT 1 FROM t WITH INCREMENT FOR a"],
    ["`:=`", "SELECT @a := 1"],
    ["`NEXT_VALUE`", "SELECT s.NEXT_VALUE"],
    ["`BENCHMARK`", "SELECT BENCHMARK(1, 1)"],
    ["`INCR`", "SELECT INCR(a) FROM t"],
    ["`DBLINK`", "SELECT 1 FROM DBLINK(s, 'x') AS t(a INT)"],
    ["`@` behind its name", "SELECT 1 FROM t@s"],
    ["`CHAR_TO_CLOB`", "SELECT CHAR_TO_CLOB('x')"],
  ] as const) {
    expect([named, DOC.includes(named), refuseWrite(statement) !== undefined]).toEqual([named, true, true]);
  }
});
