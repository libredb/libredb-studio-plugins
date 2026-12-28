/**
 * `onlyReads` (src/reading.ts): which statements are ended on the cluster once nobody wants more of their rows, and
 * which are read to their end. What the package then does is tests/integration/rows-as-asked.test.ts's.
 */
import { describe, expect, test } from "bun:test";
import { onlyReads } from "../../src/reading";

describe("a statement that only reads", () => {
  test.each([
    "SELECT * FROM t",
    "select 1",
    "WITH a AS (SELECT 1) SELECT * FROM a",
    "TABLE tpch.sf1.orders",
    "VALUES (1), (2)",
    "SHOW CATALOGS",
    "DESCRIBE t",
    "DESC t",
    "  -- a note\n/* INSERT */ ( ( SELECT 1 ) )",
    "(TABLE t)",
    // A word in a string, a comment or a quoted name, and a name that is only like one.
    "SELECT 'TABLE(pg.system.query())', \"TABLE\"(1), mytable(1) FROM t -- TABLE(x)",
    "SELECT query, raw_query, \"update\", 'DELETE' FROM t",
    "SELECT a['TABLE('] FROM (TABLE t) x, tables(1)",
    // A backslash is a character of the text like any other, also right before its end.
    "SELECT * FROM t WHERE a LIKE 'x\\_%' ESCAPE '\\'",
    "SELECT split(p, '\\'), replace(a, '\\', 'TABLE(') FROM \"b\\\"",
    // A comment ends at a carriage return too, and at the pair once.
    "SELECT 1 -- a note\r FROM t -- TABLE(\r\n WHERE a = 1",
    "SELECT 1 FROM TABLE /* no call */ t (a)",
    'SELECT 1 FROM TABLE "t" (a)',
    "SELECT 1;",
  ])("%s", (statement) => {
    expect(onlyReads(statement)).toBe(true);
  });
});

describe("a statement that is not known to only read", () => {
  test.each([
    "INSERT INTO t SELECT 1",
    "UPDATE t SET a = 1",
    "CALL x.y()",
    "EXPLAIN ANALYZE INSERT INTO t SELECT 1",
    "EXECUTE IMMEDIATE 'SELECT 1'",
    "REFRESH MATERIALIZED VIEW v",
    "SELECTED",
    '"SELECT" 1',
    "'SELECT 1'",
    "'a' SELECT 1",
    "",
    "-- SELECT 1",
    "((",
    // A table function, whatever its name and wherever it is called.
    "SELECT * FROM TABLE(pg.system.query(query => 'SELECT f()'))",
    "SELECT * FROM TABLE(ms.system.procedure('EXEC dbo.archive_and_list'))",
    "select * from table (sequence(1, 3))",
    "SELECT * FROM TABLE -- a note\n /* and another */ (f())",
    "WITH a AS (SELECT * FROM TABLE(f())) SELECT * FROM a",
    "SELECT ARRAY[(SELECT count(*) FROM TABLE(f()))]",
    "TABLE(f())",
    // Trino ends the comment at the carriage return, inside brackets as well, and may read no string between two `$$`.
    "SELECT * FROM -- a note\r TABLE(f())",
    "SELECT cardinality(ARRAY[1 -- a note\r]), x FROM TABLE(sequence(1, 9)) t(x)",
    "SELECT a['\\'] FROM TABLE(f('\\'))",
    "SELECT $$ FROM TABLE(f()) $$",
    "SELECT 'no end FROM TABLE(f())",
    "SELECT 1 /* no end",
  ])("%s", (statement) => {
    expect(onlyReads(statement)).toBe(false);
  });
});

test("a text of many nested brackets is read once", () => {
  const depth = 60_000;
  const began = performance.now();
  expect(onlyReads(`SELECT ${"[".repeat(depth)}1${"]".repeat(depth)}`)).toBe(true);
  expect(onlyReads(`SELECT ${"[".repeat(depth)} FROM TABLE(f())`)).toBe(false);
  // Read anew at each bracket it takes five seconds.
  expect(performance.now() - began).toBeLessThan(1000);
});
