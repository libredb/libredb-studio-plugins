/**
 * The read-only gate: over every SQL example of AWS's user guide, over forms Trino was measured with, and over what two
 * readers of SQL would take apart differently.
 */
import { describe, expect, test } from "bun:test";
import { NOT_A_READ, refuseWrite, TABLE_FUNCTION, TWO_READINGS } from "../../src/read-only";
import { otherReading, randomTexts } from "../helpers/other-reader";
import documented from "../fixtures/documented-statements.json" with { type: "json" };
import functions from "../fixtures/trino-functions.json" with { type: "json" };

test("every example of the user guide is refused where it writes and passes where it reads", () => {
  const { statements } = documented;
  expect(statements.length).toBeGreaterThan(200);
  const wrong = statements.filter(({ sql, reads }) => {
    const why = refuseWrite(sql);
    return reads === true ? why !== undefined : reads === false ? why === undefined : why !== TABLE_FUNCTION;
  });
  expect(wrong).toEqual([]);
});

describe("a read passes", () => {
  test.each([
    "SELECT 'a;b'",
    "SELECT 1;",
    "SELECT 1 ; -- end",
    "select 1 /* a; b */;",
    'SELECT "insert" FROM t',
    "SELECT 'DROP TABLE t'",
    "SELECT created, updated_at, deleted, update, merge, table_name FROM t",
    "TABLE t",
    "VALUES 1, 2",
    "(SELECT 1) UNION (SELECT 2)",
    "((VALUES 1))",
    "WITH a AS (SELECT 1 x) SELECT x FROM a",
    "-- a note\n/* another */ SELECT 1",
    "SELECT 1 -- windows\r\nFROM t",
    "SHOW CREATE TABLE t",
    "show create view v;",
    "SHOW TABLES IN db 'a*'",
    "DESCRIBE `my-db`.t",
    "DESC t",
    "EXPLAIN SELECT 1",
    "EXPLAIN ANALYZE SELECT 1",
    "EXPLAIN ANALYZE VERBOSE SELECT 1",
    "EXPLAIN (TYPE DISTRIBUTED, FORMAT JSON) SELECT 1",
    "EXPLAIN /* why */ (FORMAT JSON) (SELECT 1)",
    "EXPLAIN (SELECT 1)",
    'SELECT * FROM "lambda:x".s.t',
    'SELECT * FROM "my_table$partitions"',
    "SELECT a[1], m['k'], ARRAY[ARRAY['x']] FROM t",
    "SELECT regexp_like(a, '\\d+') FROM t",
    "SELECT * FROM t WHERE a LIKE 'a\\_b' ESCAPE '\\'",
    "SELECT * FROM t WHERE a LIKE 'a\\_b' ESCAPE '\\';",
    "SELECT * FROM UNNEST(ARRAY[1]) AS t(x)",
    "SELECT * FROM t FOR TIMESTAMP AS OF current_timestamp",
    "SELECT * FROM (TABLE t)",
  ])("%j", (statement) => {
    expect(refuseWrite(statement)).toBeUndefined();
  });
});

describe("what is not known to read is refused", () => {
  test.each([
    "",
    "-- only a note",
    ";",
    "'SELECT 1'",
    '"SELECT" 1',
    "[SELECT 1]",
    "FROM t SELECT 1",
    "REFRESH t",
    "SELECT 1; DROP TABLE t",
    "SELECT 1; SELECT 2",
    "SELECT 1;;",
    "SELECT 1; 'x'",
    "UNLOAD (SELECT 1) TO 's3://b/' WITH (format = 'PARQUET')",
    "/* a */ UNLOAD (SELECT 1) TO 's3://b/' WITH (format = 'PARQUET')",
    "(UNLOAD (SELECT 1) TO 's3://b/')",
    "MSCK REPAIR TABLE t",
    "VACUUM t",
    "OPTIMIZE t REWRITE DATA USING BIN_PACK",
    "MERGE INTO t USING s ON 1=1 WHEN MATCHED THEN DELETE",
    "UPDATE t SET a = 1",
    "CALL system.f()",
    "SET SESSION a = 1",
    "GRANT SELECT ON t TO u",
    "USING EXTERNAL FUNCTION f(a int) RETURNS int LAMBDA 'x' SELECT f(1)",
    "EXECUTE p",
    "PREPARE p FROM DELETE FROM t",
    "CREATE TABLE t AS SELECT 1",
    "WITH a AS (SELECT 1) INSERT INTO t SELECT 1",
    "WITH a AS (SELECT 1) DELETE FROM t",
    "SELECT * INTO u FROM t",
    "SHOW CREATE TABLE t CREATE",
    "SHOW TABLES CREATE",
    "DESCRIBE CREATE t",
    "EXPLAIN",
    "EXPLAIN ANALYZE",
    "EXPLAIN ANALYZE INSERT INTO t SELECT 1",
    "EXPLAIN/**/ANALYZE/**/(FORMAT JSON) DELETE FROM t",
    "EXPLAIN --\nANALYZE INSERT INTO t VALUES 1",
    "EXPLAIN (TYPE LOGICAL, FORMAT TEXT) INSERT INTO t VALUES 1",
    "EXPLAIN EXPLAIN ANALYZE DELETE FROM t",
    "EXPLAIN (EXPLAIN SELECT 1)",
    "EXPLAIN (TYPE LOGICAL; DROP TABLE t",
    "(EXPLAIN SELECT 1)",
    "EXPLAIN ANALYZE MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE",
  ])("%j", (statement) => {
    expect(refuseWrite(statement)).toBe(NOT_A_READ);
  });

  test.each(["ALTER", "CREATE", "DEALLOCATE", "DELETE", "DROP", "EXECUTE", "INSERT", "INTO", "PREPARE"])(
    "the word %s anywhere in a query's code",
    (word) => {
      expect(refuseWrite(`SELECT a ${word} b`)).toBe(NOT_A_READ);
      expect(refuseWrite(`SELECT a ${word.toLowerCase()} b`)).toBe(NOT_A_READ);
      expect(refuseWrite(`SELECT "${word}", '${word}' /* ${word} */ -- ${word}`)).toBeUndefined();
      expect(refuseWrite(`SELECT ${word}x, x_${word} FROM t`)).toBeUndefined();
    },
  );
});

test.each([
  "SELECT * FROM TABLE(c.system.query(query => 'x'))",
  "SELECT * FROM TABLE (c.system.query(query => 'x'))",
  "SELECT * FROM TABLE/* */(c.system.query(query => 'x'))",
  "SELECT * FROM table -- a\n\t(c.system.query(query => 'x'))",
  "EXPLAIN ANALYZE SELECT * FROM TABLE(sequence(1, 3))",
  "TABLE(f())",
])("a table function is refused: %j", (statement) => {
  expect(refuseWrite(statement)).toBe(TABLE_FUNCTION);
});

test.each([
  "SELECT 1 /* a /* b */ */",
  "/* a /* b */ SELECT 1",
  "EXPLAIN /* a /* b */ SELECT 1",
  "SELECT 1 -- a\rFROM t",
  "SELECT 1 -- a\r",
  "SELECT $$a$$",
  "SELECT $a$b$a$",
  "SELECT a$b",
  "SELECT \\",
  "SELECT `a` FROM t",
  "SELECT E'a'",
  "SELECT e'a\\'b'",
  "SELECT 'open",
  'SELECT "open',
  "SELECT 1 /* open",
  "SHOW TABLES LIKE 'a;drop table t'",
  "SHOW TABLES -- ; drop table t\n",
  "DESCRIBE `a;b`",
  "SHOW TABLES /* ; */",
  "SELECT '\\' , ' ; DROP TABLE t -- '",
  "WITH q AS (SELECT '\\' , ' AS a) INSERT INTO TABLE t SELECT * FROM q -- '",
  "SHOW TABLES LIKE '\\' ' DROP TABLE t '",
  'SELECT "\\" , " ; DROP TABLE t -- "',
  "SELECT '\\\n' , '\\' , ' ; DROP TABLE t -- '",
])("what two readers take apart differently is refused: %j", (statement) => {
  expect(refuseWrite(statement)).toBe(TWO_READINGS);
});

/**
 * No function the gate lets through acts outside the query. A release that lists another set is read again before it is
 * put here.
 */
test("no function of the captured releases reaches a file, an address or another system by its name", () => {
  const names = [...functions.common, ...functions.only440, ...functions.only476];
  expect([functions.common.length + functions.only440.length, names.length]).toEqual([404, 413]);
  const outward = /http|fetch|load|file|write|read|send|exec|sleep|query|invoke|catalog|s3/i;
  expect(names.filter((name) => outward.test(name))).toEqual(["human_readable_seconds", "url_extract_query"]);
});

test("what passes is a read for a reader who escapes with a backslash as well", () => {
  let passed = 0;
  for (const text of randomTexts(
    ["SELECT", "SHOW TABLES LIKE", "WITH q AS (SELECT 1)", "EXPLAIN SELECT"],
    60_000,
    11,
  )) {
    if (refuseWrite(text) !== undefined) continue;
    passed += 1;
    const { words, goesOn } = otherReading(text);
    if (goesOn || words.some((word) => ["DROP", "INSERT"].includes(word))) throw new Error(JSON.stringify(text));
  }
  expect(passed).toBeGreaterThan(1_000);
});
