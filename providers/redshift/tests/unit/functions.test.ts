/** The statement that asks for a plan, and the literals of an export that a bare text would change. */
import { expect, test } from "bun:test";
import type { GrammarFacts } from "@libredb/provider-sdk/manifest";
import { grammarFromFacts } from "@libredb/provider-sdk/sql";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { planStatement, redshiftLiteral } from "../../src/functions";
import { factsOf } from "../../src/statement";

const [engine] = manifest.engines;
const grammar = grammarFromFacts(engine?.sqlText.grammar as unknown as GrammarFacts);
const plan = (statement: string) => planStatement("redshift-text", statement, "analyze", grammar);
const literal = (value: unknown, declared: string) => redshiftLiteral(value, declared, String);

test("a plan is asked for of a query and of what writes rows, and of nothing else", () => {
  const planned = [
    "SELECT 1",
    "(SELECT 1)",
    "WITH x AS (SELECT 1) SELECT 1",
    "INSERT INTO t SELECT 1",
    "UPDATE t SET a = 1",
    "DELETE FROM t",
    "CREATE TEMP TABLE t AS SELECT 1",
    "create table t diststyle even as (select 1)",
  ];
  for (const statement of planned) {
    expect(plan(statement)).toEqual({
      statement: `EXPLAIN ${statement}`,
    });
  }
  for (const statement of ["CREATE TABLE t (a int)", "CREATE VIEW v AS SELECT 1", "EXPLAIN SELECT 1", "COPY t", ""]) {
    expect(plan(statement)).toEqual({ declined: null });
  }
});

test("a VARBYTE and a SUPER are written as the server reads them back", () => {
  expect(literal("6162", "varbyte")).toBe("FROM_HEX('6162')");
  expect(literal('{"a":"it\'s \\\\"}', "super")).toBe(String.raw`JSON_PARSE('{"a":"it''s \\\\"}')`);
  expect(literal("6g", "varbyte")).toBeNull();
  expect(literal("x", "varchar(10)")).toBeNull();
  expect(literal(1, "super")).toBeNull();
});

test("what is known of a statement before it is sent", () => {
  expect(factsOf("SELECT 1")).toEqual({ paged: true, reads: true, shows: false });
  expect(factsOf("SELECT my_function()")).toEqual({ paged: true, reads: false, shows: false });
  expect(factsOf("SELECT 1 INTO t")).toEqual({ paged: false, reads: false, shows: false });
  expect(factsOf("SHOW DATABASES")).toEqual({ paged: false, reads: true, shows: true });
  expect(factsOf("SELECT '\\'")).toMatchObject({ paged: false, reads: false });
  expect(factsOf("SET a TO 1")).toEqual({ paged: false, reads: false, shows: false });
});
