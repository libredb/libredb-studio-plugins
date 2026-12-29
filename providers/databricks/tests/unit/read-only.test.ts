/**
 * The read-only check, attacked as if nothing stood behind it: what runs on a read-only connection, what does not, and
 * why. The texts are written from the language reference; none was run on Databricks.
 */
import { describe, expect, test } from "bun:test";
import { OPTIONS_RULES, READ_FUNCTIONS, REFUSED_FUNCTIONS } from "../../src/read-functions";
import { refuseWrite } from "../../src/read-only";
import listed from "../fixtures/documented/functions.json" with { type: "json" };

const READS = [
  "SELECT 1", "select * from a.b.c limit 10;", "WITH t(x, y) AS (SELECT 1, 2), u(z) AS (SELECT 3) SELECT * FROM t, u",
  "WITH RECURSIVE r(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT * FROM r",
  "FROM t |> WHERE a > 1 |> AGGREGATE count(*) AS n GROUP BY b", "TABLE a.b", "VALUES (1, 'a'), (2, 'b')",
  "SHOW CREATE TABLE a.b", "SHOW TABLES IN a LIKE 'x*'", "DESCRIBE HISTORY a.b", "DESCRIBE TABLE EXTENDED a.b AS JSON",
  "EXPLAIN FORMATTED SELECT 1", "SELECT /*+ BROADCAST(a) */ * FROM a JOIN b USING (id)", "SELECT r'\\d+' RLIKE 'x', 'it\\'s', 'a''b'",
  "SELECT * FROM t VERSION AS OF 3", "SELECT * FROM t TIMESTAMP AS OF '2026-01-01'", "SELECT * FROM t@v3", "SELECT v:a.b[0]::STRING FROM t",
  "SELECT x, row_number() OVER (PARTITION BY a ORDER BY b) AS n FROM t QUALIFY n = 1", "SELECT transform(a, x -> x + 1) FROM t",
  "SELECT CAST(a AS DECIMAL(10, 2)), a::VARCHAR(3) FROM t", "SELECT * FROM range(10) AS t(id)", "SELECT system.builtin.abs(-1)",
  "SELECT * FROM t PIVOT (sum(a) AS s FOR b IN ('x' AS x, 'y' AS y))", "SELECT count(*) FILTER (WHERE a) FROM t GROUP BY GROUPING SETS ((a), (b))",
  "SELECT `update`, t.delete FROM t", "SELECT * EXCEPT (a) FROM t", "SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY a) FROM t",
  "SELECT :p, * FROM table_changes('t', 1)", "SELECT a FROM t WHERE b = :b -- note\n", "SELECT * FROM t TABLESAMPLE (10 PERCENT) REPEATABLE (3)",
  "(SELECT 1)", "((SELECT (1)))", "SELECT (a + b) * 2 FROM t", "SELECT DISTINCT (a) FROM t", "SELECT count(DISTINCT (a)) FROM t", "SELECT * FROM (SELECT 1) x",
  "SELECT * FROM (VALUES (1), (2)) AS t(a)", "SELECT * FROM (VALUES (1), (2)) t(a)", "SELECT * FROM VALUES (1), (2) t(a)", "SELECT 1 UNION ALL (SELECT 2)", "SELECT 1 UNION SELECT (2)", "SELECT 1 UNION ALL SELECT (2)", "SELECT a FROM t WHERE NOT (a = 1) AND b NOT IN (1, 2)",
  "SELECT a FROM t WHERE a IN (SELECT (b) FROM u)", "WITH a AS (SELECT (b + 1) AS c FROM t) SELECT (c) FROM a", "SELECT a FROM t WHERE NOT EXISTS (SELECT 1 FROM u)", "SELECT CASE WHEN (a) THEN (1) ELSE (2) END IN (1) FROM t",
  "SELECT * EXCEPT (a), t.* EXCEPT (b), count(*) FROM t", "SELECT * FROM t JOIN u ON (t.a = u.a) WHERE (a) OR (b)", "SELECT * FROM t LEFT JOIN (SELECT 1 AS a) u USING (a)", "SELECT * FROM t, LATERAL (SELECT 1)", "SELECT * FROM t JOIN LATERAL (VALUES (1)) u", "SELECT * FROM t, LATERAL (WITH a AS (SELECT 1) SELECT * FROM a)", "SELECT count(DISTINCT (a)), count( /* a */ DISTINCT (a), (b)) FROM t",
  "SELECT * FROM t LATERAL VIEW OUTER explode(a) x AS y", "SELECT a FROM t GROUP BY ROLLUP (a)", "SELECT a FROM t GROUP BY a WITH ROLLUP ORDER BY (a), abs(a)", "SELECT * FROM t TIMESTAMP AS OF now() u", "SELECT * FROM (SELECT 1) `match_recognize`(a)", "SELECT a FROM t WHERE zone IN ('x') AND date BETWEEN (1) AND (2)",
  "SELECT 1.5, 1., .5, 1e5, 1E-5, 1.5e3, 10L, 1.5BD, 1.0 + 2", "SELECT a LIKE ANY ('x'), a LIKE ALL ('x') FROM t", "SELECT a IS NOT DISTINCT FROM (b) FROM t", "SELECT extract(YEAR FROM (a)) FROM t",
  "SELECT * FROM t |> WHERE (a) |> SELECT (a)", "SELECT 'INSERT INTO t', `drop` -- DROP TABLE t\nFROM t /* DELETE */", "SELECT 1 -- C:\\dir\n", "SELECT a -- it's a note\nFROM t", "SELECT 'é', `é` FROM t",
  "SELECT from_json(a, 'x INT') FROM t", "SELECT from_json(a, 'x INT', map('mode', 'FAILFAST', 'dateFormat', 'dd/MM/yyyy')) FROM t", "SELECT `from_json`(a, 'x INT', MAP(\"MODE\", \"FAILFAST\"))", "SELECT to_json(struct(a, b), map('pretty', 'true')) FROM t",
  "SELECT schema_of_csv('1|a', map('sep', '|'))", "SELECT system.builtin.from_csv('1', 'a INT', map('sep', ',')), 1", "SELECT from_json(from_json(a, 'x STRING').x, 'y INT', map('mode', 'FAILFAST')) FROM t", "SHOW TABLES IN a.b", "DESC t",
  "SELECT * FROM (WITH a AS (SELECT 1), b(c) AS (SELECT 2) SELECT * FROM a)", "SELECT * FROM (WITH RECURSIVE a(n) AS (SELECT 1), b(m) AS (SELECT 2) SELECT * FROM a)", "WITH RECURSIVE a(n) MAX RECURSION LEVEL 5 AS (SELECT 1) SELECT * FROM a",
]; // prettier-ignore

const REFUSED = [
  "INSERT INTO t VALUES (1)", "WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a", "FROM a INSERT INTO b SELECT *", "FROM a INSERT OVERWRITE TABLE b SELECT *",
  "SELECT 1; DROP TABLE t", "DROP TABLE t", "CALL p()", "EXECUTE IMMEDIATE 'DROP TABLE t'", "BEGIN SELECT 1; END", "SET x = 1", "USE a.b", "OPTIMIZE t",
  "EXPLAIN DROP TABLE t", "EXPLAIN EXTENDED INSERT INTO t VALUES (1)", "SELECT main.default.f(1)", "SELECT f(1)", "SELECT `f`(1)", "SELECT `and`(1)",
  "SELECT main.builtin.abs(1)", "SELECT x.system.builtin.abs(1)", "SELECT ai_query('m', 'x')", "SELECT system.ai.ai_query('m', 'x')", "SELECT AI_GEN('x')",
  "SELECT http_request(conn => 'c')", "SELECT * FROM read_files('s3://a/b')", "SELECT * FROM remote_query('c', query => 'x')", "SELECT reflect('a', 'b')",
  "SELECT `java_method`('a', 'b')", "SELECT IDENTIFIER('ref' || 'lect')('a')", "SELECT secret('a', 'b')", "SELECT create_file('a')", "SELECT xpath_string('<a/>', 'a')",
  "SELECT TRANSFORM (a) USING 'cat' AS (b) FROM t", "SELECT * FROM csv.`s3://a/b`", "SELECT 1 /* a /* b */ c */", "SELECT /*+ X */*/ f(1)", "SELECT /*+ BROADCAST('a') */ 1",
  "SELECT 1 -- \\\n, f(2)", "SELECT 1 --\r, f(2)", "SELECT \"a\\\" , f(1), \"b\"", "SELECT $$a$$", "SELECT 1\u00a0, 2", "SELECT f /* c */ (1)", "SELECT f\n(1)",
  "WITH a AS (SELECT 1), b AS (SELECT (2), f(1)) SELECT 1", "WITH a AS (SELECT 1) SELECT (1), f(1)", "WITH a AS (SELECT (1), f(1)) SELECT 1",
  "SELECT (1), f(1)", "WITH a AS (VALUES (1), f(1)) SELECT 1", "WITH a AS (SELECT 1) TABLE a |> SELECT (1), f(1)", "WITH a AS (SELECT 1) FROM a |> SELECT (1), f(1)",
  "WITH a AS (SELECT 1) VALUES (1), f(1)", "SELECT * FROM t LATERAL VIEW f(1) x AS y", "LIST 's3://a'", "DESCRIBE QUERY SELECT f(1)",
  // Behind a WITH, a name with columns is an entry of it only while its list goes on.
  "WITH a AS (SELECT 1) (SELECT 1) ORDER BY (1), f(1)", "SELECT a FROM t GROUP BY a WITH ROLLUP ORDER BY (1), f(1)", "WITH a AS (SELECT 1) SELECT * FROM a ORDER BY (1), f(1)", "SELECT with(1), (1), f(1)",
  // A column may be named WITH, and a bracket that begins with it is no query.
  "SELECT (with, (1), f(1)) FROM t", "SELECT (with, abs(1), f(1)) FROM t", "SELECT (with AS a, (1), f(1)) FROM t", "SELECT (with a, (1), f(1)) FROM t", "SELECT a IN (with, (1), f(1)) FROM t", "SELECT (with + (1), f(1)) FROM t", "SELECT (with AS (a), (1), f(1)) FROM t",
  // A function may be named as a keyword is.
  "SELECT over(1)", "SELECT select(1)", "SELECT (select(1))", "SELECT (select(1), 2)", "SELECT (select(1) IS DISTINCT FROM 2)", "SELECT abs(select(1))", "SELECT substring(select(1) FROM 2)", "SELECT 1, rollup(1)", "SELECT a FROM t ORDER BY rollup(1)",
  "SELECT 1 + sets(1)", "SELECT a, from(1)", "SELECT 2 * from(1)", "SELECT values(1)", "SELECT table(1)", "SELECT a FROM t WHERE over(1)", "SELECT * FROM t, over(1)", "SELECT * FROM over(1)", "SELECT * FROM t JOIN over(1)", "SELECT * FROM STREAM over(1)",
  "SELECT varchar(1)", "SELECT 1 = in(1)", "SELECT * FROM t TIMESTAMP AS OF over(1)", "SELECT INTERVAL over(1) DAY", "SELECT a AT TIME ZONE over(1) FROM t", "SELECT NOT over(1)", "SELECT a | where(1) FROM t", "SELECT case(1)", "SELECT include(1)", "SELECT escape(1)", "SELECT as(1)",
  "SELECT * FROM t |> EXTEND over(1)", "SELECT * FROM t |> CALL f(1)", "SELECT a[over(1)] FROM t", "SELECT -over(1)", "SELECT a->over(1)", "SELECT trim(BOTH over(1) FROM a) FROM t",
  // A number that touches a word.
  "SELECT 1.FROM over(1)", "FROM a SELECT 1.INSERT INTO b", "SELECT 1f(1)", "SELECT 1.f(1)", "SELECT 1.5.over(1)",
  // Files by their path.
  "SELECT * FROM csv.`file.csv`", "SELECT * FROM `JSON`.`a b`", "SELECT * FROM csv.\"file\"", "DESCRIBE HISTORY 's3://a/b'", "DESC DETAIL '/a'", "SELECT * FROM delta.`abfss://a@b/c`",
  // Characters and comments another reader could take otherwise.
  "SELECT 1\u000b, 2", "SELECT 1\u2028, 2", "SELECT 1 /*+ a */*/", "SELECT 'a", "SELECT `a", "SELECT 1 /* a", "SELECT \"a'b\"", "SELECT é(1)", "SELECT 1 # a", "SELECT \\ 1", "SELECT (1", "SELECT 1)", "SELECT 1;;", ";", "SELECT 1; -- a\nSELECT 2",
  // An alias stands behind AS and behind a bracket's end, and so do a condition of a row pattern and the options of a table.
  "SELECT * FROM (SELECT 1 AS a) MATCH_RECOGNIZE (ORDER BY (a) PATTERN (z) DEFINE z AS f(a))", "SELECT * FROM (SELECT 1 AS a) match_recognize (ORDER BY (a) MEASURES (a) AS b PATTERN (z) DEFINE z AS f(a))", "SELECT * FROM t MATCH_RECOGNIZE (ORDER BY a PATTERN (z) DEFINE z AS a > 1)",
  "SELECT * FROM t TIMESTAMP AS OF current_date() WITH ('path' = '/a')", "SELECT * FROM t TIMESTAMP AS OF (now()) WITH (`path` = '/a') u", "SELECT * FROM t FOR SYSTEM_TIME AS OF now() /* a */ with\n('path' = '/a')", "SELECT next(1)", "SELECT prev(1), classifier()",
  // A keyword that would be the name of a function there, and a name in double quotes, which one setting of Spark reads.
  "SELECT a, LATERAL(1) FROM t", "SELECT * FROM t JOIN LATERAL(1)", "SELECT a, lateral((SELECT 1)) FROM t", "SELECT (DISTINCT(1))", "SELECT 1 + (distinct (1))", "SELECT \"f\"(1)", "SELECT 'f' /* a */ (1)",
  "SELECT * FROM t WITH ('a' = 'b')", "SELECT system.`builtin`.read_files('a')", "SELECT `read_files`('a')", "SELECT\tREAD_FILES\n(\n'a')", "SELECT read_files/* a */('a')",
]; // prettier-ignore

test("a read passes", () => {
  for (const text of READS) expect([text, refuseWrite(text)]).toEqual([text, undefined]);
});

test("everything else is refused, and says that nothing was sent", () => {
  for (const text of REFUSED)
    expect([text, refuseWrite(text) ?? "it passes"]).toEqual([text, expect.stringContaining("Nothing was sent.")]);
});

test("every first word of the reference that is no read's", () => {
  const words = `ALTER ANALYZE CACHE CALL CLEAR COMMENT CONVERT COPY CREATE DECLARE DELETE DENY DROP EXECUTE FSCK GENERATE GET GRANT
    INSERT LIST LOAD MERGE MSCK OPTIMIZE PUT REFRESH REMOVE REORG REPAIR RESET RESTORE REVOKE SET SYNC TRUNCATE UNCACHE UNDROP UNSET
    UPDATE USE VACUUM ADD BEGIN END KILL REPLACE`;
  for (const word of words.trim().split(/\s+/)) {
    for (const text of [`${word} a`, `(${word} a)`, `/* a */ ${word.toLowerCase()} a`, `EXPLAIN ${word} a`]) {
      expect([text, refuseWrite(text) === undefined]).toEqual([text, false]);
    }
  }
});

describe("an options argument", () => {
  /** Calls with one options argument each, for every function that takes one. */
  const calls = (options: string): string[] =>
    [...OPTIONS_RULES].flatMap(([name, { at }]) =>
      [name, name.toUpperCase(), `\`${name}\``, `system.builtin.${name}`].map(
        (called) => `SELECT ${called}(${["a", "'x INT'"].slice(0, at).join(", ")}, ${options}) FROM t`,
      ),
    );

  test("passes with each of its function's names, in any case", () => {
    for (const [name, { at, keys }] of OPTIONS_RULES) {
      for (const key of keys) {
        const before = ["a", "'x INT'"].slice(0, at).join(", ");
        const text = `SELECT ${name}(${before}, map('${key.toUpperCase()}', 'v')) FROM t`;
        expect([text, refuseWrite(text)]).toEqual([text, undefined]);
      }
    }
  });

  test.each([
    "map('schema.registry.address', 'v')",
    "map('mode', 'FAILFAST', 'schema.registry.address', 'v')",
    "map('Schema.Registry.Address', 'v')",
    "map('confluent.schema.registry.basic.auth.credentials.source', 'v')",
    "map('schemaLocationKey', 'v')",
    "map('badRecordsPath', 'v')",
    "map('pathGlobFilter', 'v')",
    "map('rowValidationXSDPath', 'v')",
    "map('compression', 'v')",
    "map('unknown', 'v')",
    "map('mode' || '', 'v')",
    "map('mo' 'de', 'v')",
    "map('mo''de', 'v')",
    "map('mode', 'a' 'b')",
    "map(r'mode', 'v')",
    "map('\\u006dode', 'v')",
    "map('mode', 'a\\'b')",
    "map('mode', b)",
    "map(b, 'mode')",
    "map(upper('mode'), 'v')",
    "map('mode')",
    "map('mode', 'v',)",
    "map()",
    "map('mode', 'v') || map('a', 'b')",
    "map_concat(map('mode', 'v'), b)",
    "map_from_entries(b)",
    "map_from_arrays(array('mode'), array('v'))",
    "str_to_map('mode:v')",
    "`map`('mode', 'v')",
    "system.builtin.map('mode', 'v')",
    "(map('mode', 'v'))",
    "CASE WHEN a THEN map('mode', 'v') END",
    "options => map('mode', 'v')",
    "opts",
    "t.opts",
    "NULL",
    ":opts",
    "map('mode', 'v'), map('schema.registry.address', 'v')",
  ])("is refused as %s", (options) => {
    for (const text of calls(options))
      expect([text, refuseWrite(text) ?? "it passes"]).toEqual([text, expect.stringContaining("Nothing was sent.")]);
  });

  test("cannot hide behind the arguments before it or in another call", () => {
    const map = "map('schema.registry.address', 'v')";
    for (const text of [
      `SELECT from_json(a, 'x INT', from_json(b, 'y INT', ${map}))`,
      `SELECT from_json(from_json(b, 'y INT', ${map}), 'x INT')`,
      `SELECT from_json(a, schema_of_json('{}', ${map}))`,
      `SELECT from_json(a[1, 2], ${map})`,
      `SELECT from_json(schema => 'x INT', options => ${map}, jsonStr => a)`,
      `SELECT from_json(options = > ${map}, jsonStr => a)`,
      `SELECT from_json /* a */ (a, 'x INT', /* b */ ${map})`,
      `SELECT * FROM t |> SELECT to_json(a, ${map})`,
    ]) {
      expect([text, refuseWrite(text) === undefined]).toEqual([text, false]);
    }
  });

  test("a function whose options are described elsewhere is not on the list of reads", () => {
    for (const name of ["from_avro", "to_avro", "schema_of_avro", "schema_of_xml", "from_xml"]) {
      expect(refuseWrite(`SELECT ${name}(a, 'b') FROM t`)).toContain(`calls ${name}, which takes a path or an address`);
    }
  });
});

describe("the functions of the reference", () => {
  test("stand each on one side", () => {
    const [reads, refused] = [[...READ_FUNCTIONS], [...REFUSED_FUNCTIONS.keys()]];
    expect(reads.filter((name) => REFUSED_FUNCTIONS.has(name))).toEqual([]);
    expect([...reads, ...refused].toSorted()).toEqual(listed.functions.toSorted());
    expect([reads.length, refused.length]).toEqual([717, 75]);
  });

  test("pass and are refused as a call, in each way a name is written", () => {
    for (const name of listed.functions) {
      const passes = READ_FUNCTIONS.has(name);
      for (const called of [name, name.toUpperCase(), `\`${name}\``, `system.builtin.${name}`]) {
        expect([called, refuseWrite(`SELECT ${called}(1)`) === undefined]).toEqual([called, passes]);
      }
      expect([name, refuseWrite(`SELECT main.default.${name}(1)`) === undefined]).toEqual([name, false]);
      expect([name, refuseWrite(`SELECT * FROM t, ${name} (1)`) === undefined]).toEqual([name, passes]);
    }
  });
});

test("the sentence names what is in the way", () => {
  const cases: readonly (readonly [text: string, words: string])[] = [
    ["DROP TABLE t", "is not one this package can tell is a read"],
    ["SELECT 1; SELECT 2", "holds more than one statement"],
    ["SELECT * FROM t |> DROP a", "Write |> SELECT with the columns to keep."],
    [
      "SELECT * FROM a t(b)",
      "calls t, which is not one of the functions this package knows to be a read, and this connection is read-only. Nothing was sent. Write AS before an alias.",
    ],
    ["SELECT http_request('a')", "calls http_request, which reaches another system,"],
    ["SELECT `a b`(1)", "calls a function, which is not one of"],
    ["SELECT delete FROM t", "holds DELETE outside of quotes"],
    ["SELECT IDENTIFIER('a')(1)", "computes a name with IDENTIFIER"],
    ["SELECT $$a$$", "Write the text in single quotes instead of $$."],
    ["SELECT from_json(a, 'b', c)", "The options of a function have to be written as map("],
  ];
  for (const [text, words] of cases) expect(refuseWrite(text)).toContain(words);
});
