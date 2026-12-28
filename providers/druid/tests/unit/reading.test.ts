/**
 * Which statements are known to only read (`onlyReads` in src/reading.ts), so that the end of their page ends them on
 * the server. What Druid takes was measured on apache/druid:37.0.0.
 */
import { describe, expect, test } from "bun:test";
import { onlyReads } from "../../src/reading";

describe("onlyReads", () => {
  test.each([
    "SELECT 1",
    "select 1",
    "  \n\t\fSELECT 1",
    "WITH x AS (SELECT 1 AS a) SELECT * FROM x",
    "VALUES (1), (2)",
    "TABLE INFORMATION_SCHEMA.SCHEMATA",
    "EXPLAIN PLAN FOR SELECT 1",
    // It plans the INSERT and runs nothing.
    "EXPLAIN PLAN FOR INSERT INTO t SELECT 1",
    "(SELECT 1)",
    "( /* a */ ( WITH x AS (SELECT 1 AS a) SELECT * FROM x))",
    "-- INSERT\nSELECT 1",
    // A line comment ends at a carriage return too, `//` begins one, and a block comment does not nest.
    "-- note\rSELECT 1",
    "// note\nSELECT 1",
    "/* a /* b */ SELECT 1",
    "SELECT 'INSERT', \"DELETE\" FROM t -- REPLACE",
  ])("holds for %j", (statement) => {
    expect(onlyReads(statement)).toBe(true);
  });

  test.each([
    "INSERT INTO t SELECT 1",
    "REPLACE INTO t OVERWRITE ALL SELECT 1",
    "SET engine = 'msq-task'; SELECT 1",
    "UPDATE t SET a = 1",
    "SELECTED",
    '"SELECT" 1',
    "'SELECT'",
    "[SELECT 1]",
    "; SELECT 1",
    "# note\nSELECT 1",
    "-- SELECT 1",
    "/* SELECT 1",
    "((",
    "",
  ])("does not hold for %j", (statement) => {
    expect(onlyReads(statement)).toBe(false);
  });

  test("reads a long text of brackets and comments once", () => {
    const started = performance.now();
    expect(onlyReads(`${"(".repeat(200_000)}SELECT 1`)).toBe(true);
    expect(onlyReads("[".repeat(200_000))).toBe(false);
    expect(onlyReads(`${"/**/(".repeat(100_000)}SELECT 1`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
