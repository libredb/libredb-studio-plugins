/** The read-only check, form by form: what is sent on a read-only connection, what is not, and why. */
import { describe, expect, test } from "bun:test";
import { functionsOf, REFUSED_FUNCTIONS, SYS_FUNCTIONS } from "../../src/read-functions";
import reference from "../fixtures/functions.json" with { type: "json" };
import { refuseWrite, TWO_READINGS } from "../../src/read-only";

const READS = [
  "SELECT 1", "select * from lake.t limit 10;", "SELECT 1;-- a\n;", "((SELECT 1))", "VALUES (1, 'a'), (2, 'b')", "SELECT * FROM (VALUES (1)) t(a)",
  "WITH t(x, \"y z\") AS (SELECT 1, 2), u(z) AS (SELECT 3) SELECT * FROM t, u", "WITH a AS (SELECT 1) SELECT * FROM a AS b(c)", "SELECT * FROM (SELECT 1) \"probe\"(a)",
  "SELECT a.\"drop\", \"delete\", a.insert FROM t a -- DROP\n/* DELETE FROM t */", "SELECT 'INSERT INTO t', 'it''s', '\\'", "SELECT 1/* c *//2", "SELECT 1 /** c */ + 2", "SELECT 1/**/+/****/2",
  "SELECT 1FROM t", "SELECT 1.e1, .5, 7., 1e-5", "SELECT a[1], a [ ABS(1) ] FROM t", "SELECT COUNT(*), \"COUNT\"(*), count /* c */\n(*) FROM t", "SELECT CAST(a AS DECIMAL(10, 2)), CAST(b AS VARCHAR(3)) FROM t",
  "SELECT a, ROW_NUMBER() OVER (PARTITION BY b ORDER BY c) FROM t QUALIFY (a) = 1", "SELECT a FROM t GROUP BY GROUPING SETS ((a), ())", "SELECT a FROM t GROUP BY ROLLUP (a, b), CUBE(c)", "SELECT COUNT(*) FILTER (WHERE a > 1) FROM t",
  "SELECT a FROM t WHERE NOT (a = 1) AND (b) OR EXISTS (SELECT 1 FROM u) OR a IN (1, 2)", "SELECT CASE WHEN (a) THEN (1) ELSE (2) END FROM t", "SELECT ARRAY[1], MAP['a', 1], ROW(1, 2)", "SELECT * FROM t JOIN u USING (id)", "SELECT * FROM t, LATERAL (SELECT 1), UNNEST(b)",
  "SELECT * FROM t UNION ALL (SELECT 1) INTERSECT (SELECT 2) EXCEPT (SELECT 3)", "SELECT * FROM TABLE(TABLE_HISTORY('lake.t'))", "SELECT * FROM TABLE(FLATTEN(b))", "SELECT * FROM lake.t AT SNAPSHOT '1'", "SELECT TRUNCATE(1.55, 1), LEFT('a', 1), \"left\"('a', 1)",
  "SELECT * FROM TABLE(sys.reflection_lineage('a'))", "SELECT * FROM TABLE(\"sys\" . \"RECOMMEND_REFLECTIONS\"())", "SELECT \u00e9 FROM \"\u00fc\" WHERE a = '\u4e16'", "SELECT * FROM t PIVOT (SUM(a) FOR b IN ('x'))",
  "EXPLAIN PLAN FOR SELECT 1", "EXPLAIN PLAN WITHOUT IMPLEMENTATION FOR (SELECT 1)", "explain plan including all attributes as json for with a as (select 1) select 1", "EXPLAIN PLAN AS XML FOR VALUES (1)",
  "DESCRIBE lake.t", "DESC TABLE lake.t", "DESCRIBE FUNCTION Business.f", "DESCRIBE SELECT 1",
  "SHOW SCHEMAS", "SHOW DATABASES", "SHOW TABLES IN lake", "SHOW VIEWS", "SHOW FUNCTIONS", "SHOW BRANCHES IN n", "SHOW TAGS IN n", "SHOW LOG IN n", "SHOW LOGS IN n", "SHOW TBLPROPERTIES lake.t", "SHOW CREATE TABLE lake.t", "SHOW CREATE VIEW v",
]; // prettier-ignore

const REFUSED = [
  // The other methods of the grammar.
  "ALTER TABLE t ADD COLUMNS (a INT)", "ANALYZE TABLE t FOR ALL COLUMNS COMPUTE STATISTICS", "ASSIGN BRANCH a", "CALL p()", "COPY INTO t FROM '@lake/a'", "CREATE TABLE t (a INT)", "CREATE TABLE t AS SELECT 1", "CREATE VIEW v AS SELECT 1", "DELETE FROM t", "DROP TABLE t",
  "GRANT SELECT ON t TO USER a", "INSERT INTO t VALUES (1)", "MERGE INTO t USING u ON (a) WHEN MATCHED THEN DELETE", "MERGE BRANCH a INTO b", "OPTIMIZE TABLE t", "REFRESH REFLECTION a", "RESET a", "REVOKE SELECT ON t FROM USER a", "ROLLBACK TABLE t TO SNAPSHOT '1'", "SET a = 1", "TRIGGER PIPE p", "TRUNCATE TABLE t",
  "UPDATE t SET a = 1", "USE lake", "VACUUM TABLE t EXPIRE SNAPSHOTS", "SHOW FILES IN lake", "SHOW", "SHOW CREATE", "SHOW DROP TABLES", "EXPLAIN JSON FOR SELECT 1", "EXPLAIN SELECT 1", "EXPLAIN PLAN FOR INSERT INTO t VALUES (1)", "EXPLAIN PLAN WITH ALL ATTRIBUTES FOR SELECT 1", "EXPLAIN PLAN FOR EXPLAIN PLAN FOR SELECT 1", "(SHOW TABLES)", "(DESCRIBE t)", "(TABLE t)", "TABLE t",
  "WITH a AS (DELETE FROM t) SELECT 1", "(INSERT INTO t SELECT 1)", "WITH a AS (SELECT 1) INSERT INTO t SELECT 1", "SELECT 1 INTO t", "SELECT 1FROM(SELECT 1)DROP", "DESCRIBE DELETE FROM t", "SELECT delete FROM t", "in\u017fert INTO t VALUES (1)", "SELECT 1 FROM t \u0131nto u",
  // Calls.
  "SELECT f(1)", "SELECT f\n(1)", "SELECT f/* c */(1)", "SELECT f--c\r(1)", "SELECT \"f\"(1)", "SELECT \"f\"\"\"(1)", "SELECT Business.f(1)", "SELECT Business . \"abs\" (1)", "SELECT 1f(1)", "SELECT 1.f(1)", "SELECT 1e5f(1)", "SELECT 0x1f(1)", "SELECT -f(1)", "SELECT a||f(1)", "SELECT a[f(1)]", "SELECT * FROM TABLE(f())",
  "SELECT * FROM lake.\"a.csv\"(type => 'text')", "SELECT * FROM TABLE(lake.external_query('x'))", "SELECT EXTERNAL_QUERY('x')", "SELECT AI_COMPLETE('x')", "SELECT * FROM TABLE(LIST_FILES('@lake'))", "SELECT x.sys.reflection_lineage('a')", "SELECT * FROM TABLE(Business.\"sys\".reflection_lineage('a'))", "SELECT reflection_lineage('a')", "SELECT sys.abs(1)", "SELECT sys.f(1)",
  "SELECT \"values\"(1)", "SELECT \"in\"(1)", "SELECT \"select\"(1)", "SELECT SETS(1)", "SELECT a, SETS (1)", "SELECT \"sets\"(1)", "SELECT MATCH_RECOGNIZE(1)", "SELECT * FROM t MATCH_RECOGNIZE (PATTERN (a) DEFINE a AS f(1))",
  "SELECT * FROM (SELECT 1 AS a) MATCH_RECOGNIZE (PATTERN (a) DEFINE a AS f(1))", "WITH a AS (SELECT 1), f(a + b) AS (SELECT 1) SELECT 1", "SELECT 1, f(1) AS a", "SELECT 1, f(a) AS (b)", "WITH f(1) AS (SELECT 1) SELECT 1", "WITH a AS (SELECT 1), f(a) SELECT 1", "WITH a AS (SELECT 1), f(a, ) AS (SELECT 1) SELECT 1", "SELECT * FROM t f(a)",
  // What another reader could take otherwise.
  "SELECT 1 // c", "SELECT 1 //*\n, f(1) --*/", "SELECT 1 /* a /* b */", "SELECT /*+ h */ 1", "SELECT 2 */* c */ 3", "SELECT 1 /*+ 2", "SELECT 1 /***/ , f(1) -- */", "SELECT 1 /***/", "SELECT `a`", "SELECT {fn ABS(1)}", "SELECT $$a$$", "SELECT a$$b", "SELECT U&'\\0041'", "SELECT U&\"\\0041\"(1)", "SELECT 1\u00a0", "SELECT 1\u000b", "\ufeffSELECT 1", "SELECT 1\u200b",
  "SELECT 'a", "SELECT \"a", "SELECT 1 /* a", "SELECT \u017fum(1)", "SELECT \"\u017fum\"(1)", "SELECT u\u017fing(1)", "SELECT 'f'(1)", "SELECT 2(1)", "SELECT # 1", "SELECT @a", "SELECT ~1", "SELECT ^1", "SELECT 1 */ 2", "SELECT \\ 1",
  "SELECT 1; SELECT 2", "; SELECT 1", ";", "", "-- a", "SELECT (1", "SELECT 1)", ")(SELECT 1", `SELECT ${"(".repeat(10_001)}1${")".repeat(10_001)}`,
]; // prettier-ignore

test("a read passes", () => {
  expect(READS.map((text) => [text, refuseWrite(text)])).toEqual(READS.map((text) => [text, undefined]));
});

test("everything else is refused, and says that nothing was sent", () => {
  for (const text of REFUSED) {
    expect([text, refuseWrite(text) ?? "it passes"]).toEqual([text, expect.stringContaining("Nothing was sent.")]);
  }
});

describe("the functions", () => {
  test("of Dremio's reference stand on one side each", () => {
    const known = functionsOf("27.0.0");
    for (const name of reference.functions)
      expect([name, known.has(name) !== REFUSED_FUNCTIONS.has(name)]).toEqual([name, true]);
  });

  const [older, newer] = [functionsOf("26.0.5-2025"), functionsOf("27.0.0")];

  test("of the server's version alone may be called", () => {
    for (const version of [undefined, "", "26.1.0", "2.7", "x27.0", "25.2.0"]) expect(functionsOf(version)).toBe(older);
    for (const version of ["27.0.0-1", "28.1.0", "100.0"]) expect(functionsOf(version)).toBe(newer);
    expect([...older].filter((name) => !newer.has(name))).toEqual([]);
    expect([...newer].filter((name) => !older.has(name))).toHaveLength(14);
    expect(refuseWrite("SELECT PARSE_JSON('1')", "26.0.5")).toContain("PARSE_JSON");
    expect(refuseWrite("SELECT PARSE_JSON('1')", "27.0.0")).toBeUndefined();
  });

  test("on the list pass in every spelling, and behind a name only those of sys", () => {
    for (const name of newer) {
      for (const text of [`SELECT ${name}(1)`, `SELECT ${name.toLowerCase()} (1)`, `SELECT "${name}"\r(1)`]) {
        expect([text, refuseWrite(text, "27.0")]).toEqual([text, undefined]);
      }
      expect([name, refuseWrite(`SELECT a.${name}(1)`, "27.0") === undefined]).toEqual([name, false]);
    }
    for (const name of SYS_FUNCTIONS) expect(refuseWrite(`SELECT * FROM TABLE(sys.${name}('a'))`)).toBeUndefined();
  });

  test("that do more than read say what they do", () => {
    for (const [name, does] of REFUSED_FUNCTIONS) {
      expect(newer.has(name)).toBe(false);
      expect(refuseWrite(`SELECT "${name.toLowerCase()}"('x')`)).toBe(
        `The statement calls ${name}, which ${does}, and this connection is read-only. Nothing was sent.`,
      );
    }
  });
});

describe("the reason", () => {
  test.each([
    ["DROP TABLE t", "This statement is not one this package can tell is a read,"],
    ["SELECT 1; SELECT 2", "The text holds more than one statement,"],
    ["SELECT drop FROM t", "The statement holds DROP outside of quotes,"],
    ["SELECT f(1)", "The statement calls f, which is not one of the functions this package knows to be a read,"],
    ['SELECT "a b"(1)', "The statement calls a function, which is not one of the functions"],
    ["SELECT 1 // c", TWO_READINGS],
  ])("of %j", (text, words) => {
    expect(refuseWrite(text)).toStartWith(words);
  });

  test("tells of AS where the name can be an alias, and only there", () => {
    expect(refuseWrite("SELECT * FROM t u(a)")).toEndWith("Nothing was sent. Write AS before an alias.");
    for (const text of ["SELECT f(1)", "SELECT 1, f(1)", "SELECT a.f(1)", "SELECT 1 WHERE f(1)"]) {
      expect(refuseWrite(text)).toEndWith("Nothing was sent.");
    }
  });

  test("does not repeat a name that is no plain one", () => {
    expect(refuseWrite(`SELECT "${"x".repeat(65)}"(1)`)).toContain("calls a function,");
  });
});
