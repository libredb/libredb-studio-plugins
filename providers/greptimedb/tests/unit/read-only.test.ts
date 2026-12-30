/** The read-only gate: what it lets through, what it refuses and with which sentence. */
import { expect, test } from "bun:test";
import { EFFECTS, GRAMMAR_WORDS, READS } from "../../src/functions";
import { refuseWrite, whyNoRead } from "../../src/read-only";
import { piecesOf } from "../../src/text";

const why = (text: string): string | undefined => whyNoRead(piecesOf(text));

test.each([
  "SELECT 1",
  "select 1;",
  "; SELECT 1",
  "/* DROP TABLE t */ SELECT 1 -- DELETE",
  "(SELECT 1)",
  "((SELECT 1)) UNION (SELECT 2)",
  "VALUES (1), (2)",
  "WITH a AS (SELECT 1) SELECT * FROM a",
  'WITH a (x, y) AS (SELECT 1, 2), b AS (SELECT 3), "c d" (z) AS (SELECT 4) SELECT * FROM a, b, "c d"',
  "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 3) SELECT * FROM r",
  "WITH a AS (WITH b (x) AS (SELECT 1) SELECT x FROM b) SELECT * FROM a",
  "SELECT * FROM (SELECT 1) t(a) JOIN (SELECT 1) u (a) ON (t.a = u.a)",
  "SELECT * FROM ((SELECT 1)) t(a), (VALUES (1, 2)) v(b, c)",
  "SELECT * FROM (SELECT 1) AS t(a)",
  "SELECT count(*) FROM t TABLESAMPLE BERNOULLI (10)",
  "SELECT * FROM generate_series(1, 3) t(a)",
  "SHOW TABLES",
  "SHOW FULL COLUMNS FROM cpu WHERE Field IN ('a', 'b')",
  "SHOW CREATE TABLE cpu",
  'SHOW CREATE VIEW "shop"."busy"',
  "show create flow cpu_avg",
  "SHOW CREATE DATABASE shop",
  "DESC TABLE cpu",
  "DESCRIBE cpu",
  "EXPLAIN SELECT 1",
  "EXPLAIN (SELECT 1)",
  "EXPLAIN ANALYZE VERBOSE SELECT 1",
  "EXPLAIN ANALYZE FORMAT JSON SELECT 1",
  "TQL EVAL (0, 10, '5s') rate(up[1m]); anything",
  "tql evaluate (date_trunc('hour', now()), now(), '20m') sum by (host) (up)",
  "TQL ANALYZE VERBOSE FORMAT JSON (0, 1, '1s') vector(1)",
  "TQL EXPLAIN up",
  "WITH v (ts, val) AS (TQL EVAL (0, 1, '1s') vector(1)) SELECT * FROM v",
  "WITH v AS (TQL EVAL (0, 1, '1s') sum by (pod) (rate(up[5m] offset 1h))) SELECT * FROM v",
  "WITH v AS (SELECT 1), w AS (tql eval (now(), 1, '1s') topk(1, increase(up[30s]))) SELECT * FROM v, w",
  "SELECT count(*) FROM t WHERE message @@ 'a' AND message @@ lower('B')",
  "SELECT 'flush_table(' || $$DROP TABLE t$$ AS \"delete\"",
  'SELECT "update", t."into" FROM t',
  "SELECT insert('abc', 1, 1, 'x')",
  "SELECT count(*) FILTER (WHERE a > 1), sum(b) OVER (PARTITION BY c ORDER BY d) FROM t WHERE e IN (1, 2)",
  "SELECT DISTINCT ON (a) upper(b), c FROM t ORDER BY a",
  "SELECT CAST(a AS DECIMAL(10, 2)), a::VARCHAR(5), TIMESTAMP(3) '2024-01-01' FROM t",
  "SELECT 1e5, 1.5E3, 1.5e-3, 0x1F, 1 AS x",
  "SELECT avg(\"usage\") RANGE '5m' FILL PREV FROM cpu ALIGN '1m' BY (host) FILL LINEAR",
  "SELECT \"upper\"('a'), `lower`('B')",
  "SELECT extract(hour FROM ts), position('a' IN b), trim(BOTH ' ' FROM c) FROM t",
  "SELECT a FROM t GROUP BY GROUPING SETS ((a), ())",
])("a read passes: %s", (text) => {
  expect(why(text)).toBeUndefined();
});

const NOT_KNOWN =
  "is not a read this package knows, and this connection is read-only: turn off Read-only in its settings to run it. Nothing was run.";

test.each<[string, string]>([
  ["INSERT INTO t VALUES (1)", "INSERT"],
  ["insert into t values (1)", "INSERT"],
  ["REPLACE INTO t VALUES (1)", "REPLACE"],
  ["DELETE FROM t", "DELETE"],
  ["CREATE TABLE t (ts TIMESTAMP TIME INDEX)", "CREATE"],
  ["ALTER TABLE t ADD COLUMN a INT", "ALTER"],
  ["DROP TABLE t", "DROP"],
  ["/* SELECT */ DROP TABLE t", "DROP"],
  ["-- SELECT\nDROP TABLE t", "DROP"],
  ["(DROP TABLE t)", "DROP"],
  ["TRUNCATE TABLE t", "TRUNCATE"],
  ["COPY t TO '/tmp/x'", "COPY"],
  ["COPY (SELECT 1) TO '/tmp/x'", "COPY"],
  ["ADMIN flush_table('t')", "ADMIN"],
  ["KILL 'a/1'", "KILL"],
  ["SET time_zone = 'UTC'", "SET"],
  ["USE shop", "USE"],
  ["COMMENT ON TABLE t IS 'a'", "COMMENT"],
  ["UNDROP TABLE t", "UNDROP"],
  ["BEGIN", "BEGIN"],
  ["DECLARE c CURSOR FOR SELECT 1", "DECLARE"],
  ["EXPLAIN INSERT INTO t VALUES (1)", "INSERT"],
  ["EXPLAIN ANALYZE DELETE FROM t", "DELETE"],
  ["EXPLAIN FORMAT JSON DROP TABLE t", "DROP"],
  ["EXPLAIN EXPLAIN SELECT 1", "EXPLAIN"],
  ["EXPLAIN", "This text"],
  ['"SELECT" 1', "This text"],
  ["TQL (0, 1, '1s') up", "TQL"],
  ["TQL DROP (0, 1, '1s') up", "TQL"],
  ["SELECT * INTO x FROM t", "INTO"],
  ["SELECT 1.INTO x", "INTO"],
  ["WITH a AS (INSERT INTO t VALUES (1)) SELECT * FROM a", "INSERT"],
  ["WITH a AS (DELETE FROM t) SELECT 1", "DELETE"],
  ["SELECT 1 UPDATE", "UPDATE"],
  ["SHOW CREATE USER a", "CREATE"],
  ["SHOW CREATE TABLE t DROP", "DROP"],
  ["SHOW TABLES DELETE", "DELETE"],
  ["SELECT * FROM (SELECT 1) AS delete (a)", "DELETE"],
])("%s is refused at %s", (text, word) => {
  expect(why(text)).toBe(`${word} ${NOT_KNOWN}`);
});

test("a function with an effect is refused in every place and form", () => {
  expect(EFFECTS.size).toBe(18);
  for (const name of EFFECTS) {
    const loud = name.toUpperCase();
    const calls = `This text calls ${name}, which does more than read, and this connection is read-only. Nothing was run.`;
    for (const text of [
      `SELECT ${name}('t')`,
      `SELECT ${loud}('t')`,
      `SELECT "${name}"('t')`,
      `SELECT "${loud}"('t')`,
      `SELECT \`${name}\`('t')`,
      `SELECT '${name}'('t')`,
      `SELECT ${name} ('t')`,
      `SELECT ${name}\n\t('t')`,
      `SELECT ${name}/* ( */('t')`,
      `SELECT ${name}-- (\n('t')`,
      `SELECT a.${name}('t')`,
      `SELECT abs(${name}('t'))`,
      `SELECT 1 WHERE false AND ${name}('t') = 1`,
      `SELECT DISTINCT ON (1) ${name}('t')`,
      `SELECT * FROM ${name}('t')`,
      `SELECT * FROM (SELECT 1) ${name}(a)`,
      `SELECT 1 AS ${name}('t')`,
      `WITH a AS (SELECT ${name}('t')) SELECT * FROM a`,
      `WITH ${name} (x) AS (SELECT 1) SELECT * FROM a`,
      `EXPLAIN ANALYZE SELECT ${name}('t')`,
      `VALUES (${name}('t'))`,
      `SHOW TABLES WHERE ${name}('t') = 1`,
      `WITH a AS (TQL EVAL (${name}('t'), 1, '1s') up) SELECT * FROM a`,
      `WITH a AS (TQL EVAL (0, 1, '1s') ${name}(up)) SELECT * FROM a`,
      `WITH a AS (TQL EVAL (0, 1, '1s') sum(${loud}(up))) SELECT * FROM a`,
    ]) {
      expect([text, why(text)]).toEqual([text, calls]);
    }
    for (const text of [
      `TQL EVAL (${name}('t'), 1, '1s') up`,
      `TQL EVAL ("${loud}"('t'), 1, '1s') up`,
      `TQL EVAL (0, 1, '1s') ${name}(up)`,
    ]) {
      expect(why(text)).toBe(calls.replace("calls", "names"));
    }
    expect(why(`SELECT '${name}(' AS "${name}", ${name} FROM t`)).toBeUndefined();
  }
});

test("a function nobody looked at is refused where it is a call", () => {
  const unknown =
    "This text calls newfn, which this package does not know, and this connection is read-only. Nothing was run.";
  for (const text of [
    "SELECT newfn(1)",
    "SELECT NEWFN(1)",
    'SELECT "newfn"(1)',
    "SELECT 'newfn'(1)",
    "SELECT a.b.newfn(1)",
    "SELECT DISTINCT ON (a) newfn(b) FROM t",
    "SELECT DISTINCT ON ((SELECT 1)) newfn(b) FROM t",
    "SELECT DISTINCT ON (SELECT 1) newfn(b) FROM t",
    "SELECT DISTINCT ON (abs(1)) newfn(b) FROM t",
    "SELECT * FROM newfn(1)",
    "SELECT * FROM t WITH ORDINALITY, newfn(1)",
    "SELECT * FROM (SELECT newfn(1)) t",
    "WITH a AS (SELECT 1), b AS (SELECT newfn(2)) SELECT 1",
    "WITH a AS (SELECT 1) SELECT 1, newfn(2)",
    "WITH a AS (SELECT 1) (SELECT newfn(2))",
    "VALUES (1, newfn(1))",
    "TQL EVAL (newfn(1), 1, '1s') up",
    "WITH a AS (TQL EVAL (newfn(1), 1, '1s') up) SELECT 1",
    "WITH a AS (TQL EVAL (0, 1, '1s') rate(up[5m])) SELECT newfn(1) FROM a",
    "WITH a AS (TQL EVAL (0, 1, '1s') rate(up[5m])), b AS (SELECT newfn(1)) SELECT 1",
    "WITH a AS (SELECT (TQL), newfn(1)) SELECT 1",
    "WITH a AS (SELECT TQL FROM (SELECT 1) t WHERE newfn(1)) SELECT 1",
  ]) {
    expect([text, why(text)]).toEqual([text, unknown]);
  }
  expect(why('SELECT "in"(1)')).toStartWith("This text calls in, which this package does not know");
  expect(why(`SELECT ${"x".repeat(200)}(1)`)).toStartWith(`This text calls ${"x".repeat(60)}, which`);
  expect(why('SELECT "a\u202eb"(1)')).toStartWith("This text calls a\\u202eb, which");
});

test("a word that touches a number is refused, since the server reads two words there", () => {
  for (const text of [
    ...["SELECT 1INTO x", "SELECT .5INTO x", "SELECT 1x", "SELECT 1_000", "SELECT 0xZZ", "SELECT 1é"],
    "WITH a AS (TQL EVAL (0s, 1, '1s') up) SELECT 1",
    "WITH a AS (TQL EVAL (0, 1, '1s') up[5m]) SELECT 1x FROM a",
  ]) {
    expect(why(text)).toStartWith("A number stands in front of ");
    expect(why(text)).toEndWith("which can be read in two ways, and this connection is read-only. Nothing was run.");
  }
});

test("no name is in two lists, and every one can be met", () => {
  const all = [...EFFECTS, ...READS, ...GRAMMAR_WORDS];
  expect(new Set(all).size).toBe(all.length);
  for (const name of all) expect(name).toMatch(/^[a-z][a-z0-9_]*$/);
  for (const name of READS) expect([name, why(`SELECT ${name}(1), "${name}" (2)`)]).toEqual([name, undefined]);
});

test("closing brackets without an opening one, and very many brackets, are read to the end", () => {
  expect(why("SELECT 1)) UNION SELECT newfn(1)")).toContain("calls newfn");
  expect(why(`SELECT ${"(".repeat(200_000)}newfn(1)`)).toContain("calls newfn");
});

test("the gate refuses before anything is sent, on a read-only connection alone", () => {
  const pieces = piecesOf("DROP TABLE t");
  expect(() => refuseWrite(false, pieces)).not.toThrow();
  expect(() => refuseWrite(true, pieces)).toThrow(expect.objectContaining({ kind: "refused-before-send" }));
  expect(() => refuseWrite(true, piecesOf("SELECT 1"))).not.toThrow();
});
