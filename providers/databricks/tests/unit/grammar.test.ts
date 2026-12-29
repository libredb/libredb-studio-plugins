/** What Studio reads of a statement by the manifest's grammar: where one ends, and which ones it asks about first. */
import { expect, test } from "bun:test";
import type { ProviderManifest } from "@libredb/provider-sdk/manifest";
import {
  compileConfirmForms,
  formOperates,
  grammarFromFacts,
  hasConfirmCodeForm,
  readLeadingKeyword,
  splitExecutionUnits,
} from "@libredb/provider-sdk/sql";
import manifestJson from "../../libredb-provider.json" with { type: "json" };

const facts = (manifestJson as unknown as ProviderManifest).engines[0]?.sqlText?.grammar;
if (facts === undefined || facts === null) throw new Error("The manifest states no SQL grammar.");
const grammar = grammarFromFacts(facts);
const forms = compileConfirmForms(grammar);

/** Whether a form of the manifest asks about `text`; Studio asks about DROP, DELETE and the like by itself. */
function asks(text: string): boolean {
  const leading = readLeadingKeyword(text, grammar);
  const operates =
    leading !== null && formOperates(forms.operating, leading.keyword.toUpperCase(), text, leading.end, grammar);
  return operates || hasConfirmCodeForm(text, grammar);
}

test.each([
  ["SELECT 'a;b', \"c;d\", `e;f`, r'g\\'; SELECT 2", 2],
  ["SELECT 1 /* a /* ; */ ; */; SELECT 2", 2],
  ["SELECT 'it\\'s; one'", 1],
  ["SELECT m['a;b'], a -> 1 FROM t |> WHERE x", 1],
])("%s is %d statements", (text, count) => {
  expect(splitExecutionUnits(text, grammar)).toHaveLength(count);
});

test("a read asks nothing", () => {
  for (const text of [
    "SELECT * FROM a.b.c LIMIT 50",
    "WITH a AS (SELECT 1) SELECT * FROM a",
    "SELECT replace(a, 'x'), sync, `put` FROM t",
    "FROM t |> WHERE a > 1 |> SELECT a",
    "SELECT from_json(a, 'x INT', map('mode', 'FAILFAST')) FROM t",
    "SELECT * FROM t JOIN u USING (a)",
    "SHOW TABLES IN a.b",
    "DESCRIBE HISTORY t",
    "SHOW CREATE TABLE t",
    "EXPLAIN SELECT 1",
  ]) {
    expect({ text, asks: asks(text) }).toEqual({ text, asks: false });
  }
});

test("a statement that changes files, data or what others see asks first, as does a call that leaves the workspace", () => {
  for (const text of [
    "OPTIMIZE t",
    "VACUUM t",
    "RESTORE TABLE t TO VERSION AS OF 1",
    "COPY INTO t FROM 's'",
    "CREATE OR REPLACE TABLE t AS SELECT 1",
    "EXECUTE IMMEDIATE 'x'",
    "CALL p()",
    "SELECT ai_query('m', a) FROM t",
    "SELECT http_request(conn => 'c')",
    "SELECT reflect('a', 'b')",
    "SELECT /* c */ create_file('a')",
  ]) {
    expect({ text, asks: asks(text) }).toEqual({ text, asks: true });
  }
});
