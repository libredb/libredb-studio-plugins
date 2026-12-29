/** What a read-only connection of a product whose writes are guarded lets the editor send. */
import { describe, expect, test } from "bun:test";
import { refuseAct, refuseWrite } from "../../src/read-only";

const SENTENCE =
  "Only a statement that begins with SELECT, WITH, TABLE, VALUES, SHOW, DESCRIBE or EXPLAIN and calls no table function runs here.";

const WRITES = [
  "INSERT INTO memory.z.t VALUES 1",
  "UPDATE memory.z.t SET a = 1",
  "DELETE FROM memory.z.t",
  "MERGE INTO memory.z.t t USING memory.z.t s ON t.a = s.a WHEN MATCHED THEN UPDATE SET a = 9",
  "TRUNCATE TABLE memory.z.t",
  "CREATE TABLE memory.z.w AS SELECT 1 AS a",
  "CREATE VIEW memory.z.w AS SELECT 1 AS a",
  "ALTER TABLE memory.z.t RENAME TO memory.z.w",
  "DROP TABLE memory.z.t",
  "REFRESH MATERIALIZED VIEW memory.z.m",
  "ANALYZE memory.z.t",
  "GRANT SELECT ON memory.z.t TO USER u",
  "CALL system.runtime.kill_query('a', 'x')",
  "SET SESSION query_max_run_time = '1m'",
  "USE memory.z",
  "PREPARE q FROM SELECT 1",
  "EXECUTE q",
  "START TRANSACTION",
  "COMMIT",
  "ROLLBACK",
];

/** What may stand in front of a statement without being one. */
const BEFORE = [
  "",
  " \t\r\n",
  "-- a\n",
  "-- SELECT 1\r",
  "/* SELECT */ ",
  "/*+ SELECT */ ",
  "/*! SELECT */ ",
  "--+ SELECT\n",
  "/* /* */ ",
  "(",
  "((",
];

const EXPLAINS = [
  "EXPLAIN ",
  "EXPLAIN ANALYZE ",
  "EXPLAIN ANALYZE VERBOSE ",
  "explain\nanalyze ",
  "EXPLAIN (TYPE VALIDATE) ",
  "EXPLAIN (FORMAT JSON) ",
  "EXPLAIN (TYPE DISTRIBUTED, FORMAT JSON) ",
  "EXPLAIN/*+ a */ANALYZE--b\r",
];

describe("refuseWrite", () => {
  test.each(WRITES)("refuses %s, however it begins", (write) => {
    for (const before of BEFORE) {
      expect(refuseWrite(`${before}${write}`)).toBe(SENTENCE);
      for (const explain of EXPLAINS) {
        expect(refuseWrite(`${before}${explain}${write}`)).toBe(SENTENCE);
        expect(refuseWrite(`${before.replaceAll("(", "")}${explain}${before}${write}`)).toBe(SENTENCE);
      }
    }
  });

  test.each([
    "SELECT 1",
    "select * from memory.z.t",
    "WITH x AS (SELECT 1) SELECT * FROM x",
    "TABLE memory.z.t",
    "VALUES (1, 2)",
    "SHOW CREATE TABLE memory.z.t",
    "DESCRIBE memory.z.t",
    "DESC memory.z.t",
    "(SELECT 1) UNION ALL (SELECT 2)",
    "SELECT 'INSERT INTO t', \"DROP\" FROM t -- DELETE",
    "SELECT updated, created FROM t",
    "SELECT 1;",
  ])("lets %s through, and the plan of it", (read) => {
    for (const before of BEFORE.filter((text) => !text.includes("("))) {
      expect(refuseWrite(`${before}${read}`)).toBeUndefined();
      for (const explain of EXPLAINS) expect(refuseWrite(`${before}${explain}${read}`)).toBeUndefined();
    }
  });

  test.each([
    "SELECT * FROM TABLE(memory.system.query(query => 'DROP TABLE t'))",
    "SELECT * FROM TABLE /*+ a */ (f())",
    "EXPLAIN ANALYZE SELECT * FROM TABLE(f())",
    "SELECT $$ a $$",
    "SELECT 'open",
    "SELECT /* open",
    "EXPLAIN",
    "EXPLAIN (",
    "EXPLAIN (TYPE",
    "EXPLAIN EXPLAIN SELECT 1",
    "EXPLAIN ANALYZE ANALYZE SELECT 1",
    "EXPLAIN (TYPE IO) (FORMAT JSON) SELECT 1",
    "EXPLAIN (OTHER JSON) SELECT 1",
    "EXPLAINS SELECT 1",
    "",
    "-- a",
    ";",
    "\u00a0SELECT 1",
  ])("refuses %j, which it cannot tell is a read", (statement) => {
    expect(refuseWrite(statement)).toBe(SENTENCE);
  });

  test("answers at once for a long text of one character", () => {
    const started = performance.now();
    for (const character of [
      " ",
      "(",
      "[",
      "'",
      '"',
      "`",
      "/*",
      "*/",
      "--",
      "-",
      "$",
      "$$",
      "a",
      "TABLE ",
      ",",
      "\r",
    ]) {
      for (const before of ["", "SELECT ", "EXPLAIN ", "EXPLAIN (TYPE ", "EXPLAIN (TYPE A"]) {
        refuseWrite(`${before}${character.repeat(65_536)}`);
      }
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

test("refuseAct says what the read-only connection does not do", () => {
  expect(refuseAct("kill")).toBe("Terminate Query does not run here.");
  expect(refuseAct("edit")).toBe("A definition is not changed here.");
});
