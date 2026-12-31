/** What a statement is taken for, and which forms are sent on no connection. */
import { describe, expect, test } from "bun:test";
import { BEFORE_BRACKET, FUNCTIONS } from "../../src/functions";
import { verdictOf } from "../../src/gate";
import { readText } from "../../src/texts";
import { refusedIn } from "../helpers/refused";

const verdict = (text: string) => verdictOf(readText(text));
const refusal = (text: string): string => refusedIn(() => verdict(text));

describe("the SELECTs of Harper's documentation, and forms of them, that a server answers", () => {
  test.each([
    "SELECT * FROM dev.dog",
    "SELECT * FROM dev.dog WHERE id = 1",
    "SELECT id, dog_name, age FROM dev.dog",
    "SELECT * FROM dev.dog ORDER BY age DESC",
    "SELECT DISTINCT breed_id FROM dev.dog",
    "SELECT COUNT(*) FROM dev.dog WHERE age > 3",
    "SELECT d.id, d.dog_name, b.name\nFROM dev.dog AS d\nINNER JOIN dev.breed AS b ON d.breed_id = b.id\nWHERE d.owner_name IN ('Kyle', 'Zach')\nORDER BY d.dog_name",
    "SELECT * FROM dev.dog\nWHERE SEARCH_JSON('\"Harper\" in *', name)",
    "SELECT id FROM dev.dog WHERE SEARCH_JSON('$count($)', `name`) >= 2",
    "SELECT id FROM dev.dog WHERE age = ANY (4, 5) OR age > ALL (4, 5)",
    "SELECT id FROM dev.dog WHERE NOT (age = 4) AND (id = 2 OR (id = 3))",
    "SELECT id FROM dev.dog WHERE age BETWEEN (1) AND (5) AND dog_name LIKE ('P%') AND a REGEXP ('^P')",
    "SELECT d.id FROM dev.dog d FULL OUTER JOIN dev.breed b ON (d.id = b.id)",
    "SELECT breed_id, COUNT(DISTINCT id) AS n FROM dev.dog GROUP BY breed_id HAVING (COUNT(*) > 0)",
    "SELECT CASE (age) WHEN (4) THEN (1) END AS x, IF(age > 3, 1, 0) FROM dev.dog",
    "SELECT DATE_ADD('2026-01-01', 1, 'days'), CONVERT(STRING, 1), CAST(1 AS STRING), CURRENT_TIMESTAMP",
    "SELECT convert(`int`, a), DATE_DIFF(a, b, 'day'), t.convert, t.datediff FROM t",
    "SELECT DISTINCT (age) FROM dev.dog",
    "SELECT CAST(5 AS VARCHAR(10)), CAST(a AS decimal(10, 2)) AS b FROM dev.dog",
    "SELECT upper /* c */ (name) FROM dev.dog",
    "SELECT key.key FROM key JOIN dev.open ON key.key = open.close WHERE key.key IN (1) ORDER BY key DESC NULLS LAST, key.id ASC NULLS FIRST",
    "SELECT id FROM dev.dog ORDER BY id LIMIT 1 OFFSET 1",
    "SELECT `KEY`, `Open`, t.columns FROM dev.`CLOSE`",
    "SELECT id FROM dev.dog ORDER BY id OFFSET 1 ROWS FETCH NEXT 1 ROWS ONLY",
    "SELECT t.a FROM t RIGHT OUTER JOIN u ON t.a = u.b LEFT JOIN v ON t.a = v.b",
    "SELECT -5, 1 + 2 * 3, a / 4 % 5 FROM t WHERE a > 1 AND b > 2 OR NOT 3 = c",
    "SELECT id, key, t.open, `inserted`, `go`, `interval`, `select` FROM dev.wide",
  ])("%s", (text) => {
    expect(verdict(text).kind).toBe("select");
  });
});

describe("the writes a server carries out", () => {
  test.each([
    ["INSERT INTO dev.dog (id, dog_name) VALUE (22, 'Simon')", "insert"],
    ["insert into dog(id) values(1), (UPPER('b'))", "insert"],
    ["INSERT INTO `my db`.`my (table` (`the id`) VALUES (1)", "insert"],
    ["UPDATE dev.dog SET dog_name = 'penny', age = -2 WHERE id = 1", "update"],
    ["UPDATE dev.t SET `the age` = 1, a = b", "update"],
    ["DELETE FROM dev.dog", "delete"],
    ["DELETE FROM dev.dog WHERE id IN (1, 2)", "delete"],
  ])("%s", (text, kind) => {
    expect(verdict(text)).toMatchObject({ kind, tables: [], bounded: false });
  });
});

test("every function of the list is sent, in any case", () => {
  expect(FUNCTIONS.size).toBe(69);
  for (const name of FUNCTIONS) {
    expect(verdict(`SELECT ${name}(a, b), ${name.toUpperCase()} (a, b) FROM t`).kind).toBe("select");
  }
  expect([...BEFORE_BRACKET].filter((word) => FUNCTIONS.has(word))).toEqual([]);
});

describe("the tables of a SELECT", () => {
  test.each([
    ["SELECT 1", []],
    ["SELECT a FROM t", [{ table: "t" }]],
    ["SELECT a FROM `x y`.t AS b", [{ database: "x y", table: "t" }]],
    [
      "SELECT t.a FROM a.t, b.u JOIN c.v ON t.a = v.b, d.w WHERE t.x IN (1, 2) ORDER BY a, u.b",
      ["a.t", "b.u", "c.v", "d.w"],
    ],
    ["SELECT t.a FROM a.t JOIN c.v ON (t.f = v.b) LEFT JOIN d.w USING (id, k)", ["a.t", "c.v", "d.w"]],
    ["SELECT key.a FROM a.`limit`, b.key, c.`order`", ["a.limit", "b.key", "c.order"]],
    ["SELECT a FROM a.t LIMIT 5", ["a.t"]],
    ["SELECT a FROM a.t GROUP BY a, b", ["a.t"]],
  ])("%s", (text, tables) => {
    const written = tables.map((table) =>
      typeof table === "string" ? { database: table.split(".")[0], table: table.split(".")[1] } : table,
    );
    expect(verdict(text).tables).toEqual(written as never);
  });
});

describe("what is sent on no connection", () => {
  test.each([
    ...[
      "SHOW TABLES",
      "DROP TABLE t",
      "CREATE TABLE a (b INT)",
      "WITH q AS (SELECT 1) SELECT 1",
      "(SELECT 1)",
      "`select` 1",
      "5",
    ].map((text) => [text, "SELECT, INSERT, UPDATE and DELETE"]),
    ...["SELECT", "SELECT FROM t", "SELECT WHERE a = 1"].map((text) => [text, "names nothing to read"]),
    ...[
      "SELECT id FROM t WHERE id IN (SELECT id FROM u)",
      "SELECT 1 UNION SELECT 2",
      "SELECT 1 UNION ALL (a)",
      "INSERT INTO t (id) SELECT id FROM u",
    ].map((text) => [text, "SELECT inside another statement"]),
    ["SELECT * INTO u FROM t", "INTO is not sent"],
    ["SELECT 1 GO DELETE FROM t", "GO is a word of SQL here"],
    ["SELECT (INSERT t VALUES (1))", "INSERT is a word of SQL here"],
    ["SELECT (SEARCH a FROM t)", "SEARCH is a word of SQL here"],
    ["SELECT INTERVAL 1 day", "INTERVAL is a word of SQL here"],
    ...[
      "SELECT value FROM t",
      "SELECT id, value FROM t",
      "SELECT row FROM t",
      "SELECT VALUE a FROM t",
      "SELECT id FROM t last d WHERE id = 1",
      "SELECT id FROM t WHERE source = 1",
      "SELECT id FROM t.order",
      "SELECT id FROM t limit, u",
      "SELECT id FROM t d key WHERE id = 1",
      "DELETE FROM t WHERE id = 1 key OR a = 2",
      "DELETE FROM t WHERE id = LIMIT 1 OR a = 1",
      "SELECT a FROM t WHERE b = LIMIT 1 OR a = 1",
      "SELECT a FROM t JOIN u ON a = b = ORDER BY a LIMIT 5",
      "SELECT a FROM t JOIN u ON a = b IN ORDER BY a",
      "SELECT a FROM t. ORDER BY a",
      "UPDATE t SET source = 1 WHERE id = 1",
    ].map((text) => [text, "Write a name like it in backticks"]),
    ...[
      "SELECT id FROM t 1 d WHERE id = 1",
      "SELECT id 5 FROM t",
      "SELECT id FROM t WHERE id IN 9 (1)",
      "SELECT (1) 5",
      "SELECT 1.5.5",
      "SELECT * FROM 5",
      "DELETE FROM t WHERE id = 1 1",
    ].map((text) => [text, "pass over what follows"]),
    ...["DELETE FROM t WHERE id = 1 LIMIT 5", "SELECT a FROM t LIMIT 5 LIMIT 5"].map((text) => [
      text,
      "A LIMIT ends a SELECT",
    ]),
    ...[
      "SELECT a FROM t JOIN u USING (1+1 id) WHERE a = 1",
      "SELECT a FROM t JOIN u USING 5",
      "SELECT a FROM t JOIN u USING (a,)",
    ].map((text) => [text, "columns of a USING by name"]),
    ["SELECT a FROM t ORDER BY a NULLS LAST", "behind ASC or DESC"],
    ...[
      "UPDATE t SET price = 1,5 WHERE id % 2 = 0",
      "UPDATE t SET price=1,5 WHERE 3 = id",
      "UPDATE t SET a = 1, 5, b = 4 WHERE id % 2 = 0",
      "UPDATE t SET a = (1), 5 = 2 WHERE id = 7",
      "UPDATE t SET a = 1, WHERE id = 7",
      "UPDATE t SET a",
      "UPDATE t SET",
      "UPDATE t SET a. = 1",
      "UPDATE t SET 'a' = 1",
    ].map((text) => [text, "stands column = value"]),
    ...[
      "UPDATE t SET a = CONVERT(5) WHERE id IN (1, 2)",
      "DELETE FROM t WHERE id = 1 AND CONVERT(1) = 5 AND id IN (2, 3)",
      "INSERT INTO t (id) VALUES (convert(1, 2))",
    ].map((text) => [text, "pass over what follows"]),
    ...[
      "DELETE FROM t WHERE CONVERT(open) = 1 AND price > 3 AND id = 2",
      "UPDATE t SET a = CONVERT(key) WHERE id % 2 = 0",
      "UPDATE t SET a = CONVERT(close, 5) WHERE id = 1",
      "SELECT CONVERT('int', a) FROM t",
      "SELECT CONVERT(int a) FROM t",
      "SELECT CONVERT() FROM t",
    ].map((text) => [text, "Write CONVERT(type, value), with a name for the type"]),
    ...[
      "SELECT DATEDIFF(day, a, b) FROM t",
      "SELECT id FROM t WHERE DateDiff('day', a, b) > 3",
      "UPDATE t SET a = DATEDIFF(5) WHERE id IN (1, 2, 3)",
    ].map((text) => [text, "Write DATE_DIFF(to, from, 'day')"]),
    ...[
      "DELETE FROM t WHERE id = 1 ORDER BY id",
      "DELETE FROM t WHERE id = 1 LEFT JOIN u ON a = 2",
      "UPDATE t SET a = b RIGHT JOIN u WHERE id = 1",
      "INSERT INTO t (id) VALUES (1) ORDER BY id",
    ].map((text) => [text, "belong to a SELECT"]),
    ...[
      "DELETE FROM dev.KEY",
      "DELETE FROM Open.dog",
      "DELETE FROM dev.dog WHERE CLOSE = 1",
      "UPDATE dev.dog SET Separator = 1",
      "UPDATE dev.dog SET a = KEY",
      "INSERT INTO dev.dog (Key) VALUES (1)",
      "INSERT INTO dev.KEY (a) VALUES (1)",
      "SELECT Key FROM t",
      "SELECT t.KEY FROM t",
      "SELECT columns FROM t",
    ].map((text) => [text, "Write a name like it in backticks"]),
    ...[
      "SELECT a LEFT JOIN u WHERE b < 2 ORDER BY a",
      "SELECT a, b RIGHT OUTER JOIN u WHERE b < 2",
      "SELECT a FROM t WHERE b GLOB LIMIT 5",
      "SELECT a FROM t WHERE b LIKE 'c' ESCAPE ORDER BY a LIMIT 5",
      "SELECT UNIQUE LEFT JOIN u",
      "SELECT * REMOVE COLUMN a FROM t",
      "SELECT a FROM t SEMI JOIN u ON b = c",
      "SELECT a FROM t ANTI JOIN u ON b = c",
    ].map((text) => [text, "Write a name like it in backticks"]),
    ...[
      "DELETE",
      "DELETE t",
      "DELETE FROM t x WHERE id = 1",
      "DELETE FROM t (a)",
      "DELETE FROM shop.do LIMIT 5 g WHERE id = 1",
      "DELETE FROM t, u",
    ].map((text) => [text, "DELETE FROM table"]),
    ...["UPDATE t", "UPDATE t AS d SET a = 1", "UPDATE t x SET a = 1", "UPDATE t, u SET a = 1"].map((text) => [
      text,
      "UPDATE table SET column = value",
    ]),
    ...["UPDATE", "UPDATE 'x' SET a = 1", "DELETE FROM 'x'"].map((text) => [text, "stands the name of a table"]),
    ["DELETE FROM a.b.c WHERE id = 1", "written as database.table"],
    ["SELECT TOP 5", "names nothing to read"],
    ["SELECT DISTINCT TOP (5) PERCENT FROM t", "names nothing to read"],
    ["SELECT NEW a", "NEW is a word of SQL here"],
    ["SELECT _ FROM t", "_ is a word of SQL here"],
    ["SELECT nosuch(1)", "nosuch is not a function this package knows"],
    ["SELECT nosuch /* c */ (1)", "nosuch is not a function"],
    ["SELECT `upper`(1)", "upper is not a function"],
    ["SELECT x.upper(1)", "upper is not a function"],
    ["SELECT `in`(1)", "in is not a function"],
    ["SELECT LEFT(a) FROM t", "LEFT is a word of SQL here"],
    ["SELECT SUM(a) OVER (PARTITION BY b) FROM t", "OVER is not a function"],
    ["SELECT 1 FROM t WHERE EXISTS (4)", "SELECT inside another statement"],
    ["SELECT VALUES(1)", "VALUES is a word of SQL here"],
    ["SELECT ABS(FLOAT(2)) FROM t", "FLOAT is not a function"],
    ["SELECT CAST(a AS nosuch(2)) FROM t", "nosuch is not a function"],
    ["INSERT INTO t (id) VALUES (nosuch(1))", "nosuch is not a function"],
    ["INSERT INTO t (id) VALUES (VALUES(1))", "VALUES is a word of SQL here"],
    ...[
      "INSERT t (id) VALUES (1)",
      "INSERT OR REPLACE INTO t (id) VALUES (1)",
      "INSERT IGNORE INTO t (id) VALUES (1)",
      "INSERT INTO t VALUES (1)",
      "INSERT INTO t SET a = 1",
      "INSERT INTO t () VALUES (1)",
      "INSERT INTO t (a b) VALUES (1)",
      "INSERT INTO t (a) VALUES 1",
      "INSERT INTO t (a) VALUES",
      "INSERT INTO t (upper(a)) VALUES (1)",
      "INSERT INTO t",
    ].map((text) => [text, "INSERT INTO table (columns) VALUES (values)"]),
    ["INSERT INTO a.b.c (id) VALUES (1)", "written as database.table"],
    ["INSERT INTO 'x' (id) VALUES (1)", "stands the name of a table"],
    ...[
      "SELECT * FROM 'x'",
      'SELECT * FROM t, "x"',
      "SELECT * FROM t JOIN 'x' ON a = b",
      "SELECT * FROM t JOIN u ON a = b, 'x'",
      "SELECT * FROM a.`limit`, 'x'",
      "SELECT * FROM (a JOIN b)",
      "SELECT * FROM upper('x')",
      "SELECT * FROM t, upper('x')",
      "SELECT * FROM",
    ].map((text) => [text, "stands the name of a table"]),
    ["SELECT * FROM a.b.c", "written as database.table"],
    ["SELECT * FROM a.", "written as database.table"],
    ["SELECT * FROM INFORMATION_SCHEMA.tables", "no INFORMATION_SCHEMA"],
    ["SELECT * FROM `INFORMATION_SCHEMA`.x", "no INFORMATION_SCHEMA"],
    ...[
      "SELECT a FROM t LIMIT 0",
      "SELECT a FROM t LIMIT 0.0",
      "SELECT a FROM t LIMIT 00 OFFSET 1",
      "SELECT a FROM t LIMIT .5",
      "SELECT TOP 0.9 a FROM t",
      "SELECT TOP 0 a FROM t",
      "SELECT TOP (0) a FROM t",
    ].map((text) => [text, "a limit of 0 as no limit"]),
    ...["SELECT (1", "SELECT 1)", "SELECT )1(", "DELETE FROM t WHERE (a = 1"].map((text) => [
      text,
      "do not close each other",
    ]),
  ])("%j", (text, reason) => {
    expect(refusal(text as string)).toContain(reason as string);
  });

  test("a refusal repeats no more than a piece of a name, and none of it hidden", () => {
    expect(refusal(`SELECT \`${"a".repeat(5_000)}\`(1)`).length).toBeLessThan(300);
    expect(refusal("SELECT `a\u202eb`(1)")).toContain("a\\u202eb");
  });
});

describe("a column without its table where a SELECT reads two", () => {
  const JOIN = "FROM s.t AS x JOIN s.u AS y ON x.id = y.id";

  test.each([
    `SELECT x.a, b ${JOIN}`,
    `SELECT TOP 5 b ${JOIN}`,
    `SELECT DISTINCT b ${JOIN}`,
    `SELECT x.a, UPPER(b) AS u ${JOIN}`,
    `SELECT x.a, SUM(b) AS n ${JOIN} GROUP BY x.a`,
    `SELECT y.b, COUNT(*) AS n ${JOIN} GROUP BY b`,
    `SELECT x.a ${JOIN} WHERE x.a = 1 AND NOT (\`b c\` = 2)`,
    `SELECT x.a ${JOIN} WHERE x.a BETWEEN 1 AND b`,
    `SELECT x.a, IF(b = 1, 2, 3) AS f ${JOIN}`,
    `SELECT x.a, CASE WHEN x.a = 1 THEN b END AS f ${JOIN}`,
    `SELECT x.a, y.b AS c ${JOIN} ORDER BY b`,
    `SELECT x.a, y.b ${JOIN} ORDER BY UPPER(b)`,
    `SELECT x.a ${JOIN} ORDER BY x.a, b DESC LIMIT 5`,
    "SELECT x.a FROM s.t AS x JOIN s.u AS y ON x.id = b",
    "SELECT x.a FROM s.t AS x JOIN s.u AS y ON x.id = COALESCE(y.id, b)",
    "SELECT x.a FROM s.t AS x LEFT JOIN s.u AS y USING (id) WHERE id = 1",
    `SELECT x.a, COUNT(*) AS n ${JOIN} GROUP BY x.a HAVING MAX(b) > 1`,
  ])("is refused: %s", (text) => {
    expect(refusal(text)).toContain("Write the table in front of each column");
  });

  test.each([
    `SELECT x.a, y.b ${JOIN} ORDER BY b DESC, a`,
    `SELECT x.a AS one, UPPER(y.b) two ${JOIN} ORDER BY one`,
    `SELECT x.*, y.b, null AS n, CURRENT_DATE AS d ${JOIN} WHERE y.b IS NOT NULL AND x.a NOT IN (1, 2) ORDER BY x.a ASC NULLS LAST LIMIT 5 OFFSET 2`,
    `SELECT x.a, COUNT(DISTINCT y.b) AS n ${JOIN} WHERE x.a LIKE 'b' GROUP BY x.a HAVING COUNT(*) > 1 ORDER BY n DESC`,
    `SELECT CONVERT(INT, x.a) AS i, DATE_DIFF(x.a, y.b, 'day') AS d, CAST(x.a AS VARCHAR(5)) AS c ${JOIN}`,
    "SELECT x.a FROM s.t x LEFT OUTER JOIN s.u y USING (id, k) INNER JOIN w ON w.id = x.id AND w.b = y.b",
    "SELECT t.a, b.c FROM t, d.b WHERE t.id = b.id",
    "SELECT t.a FROM t JOIN u ON t.id = u.id, w x, v WHERE t.id = v.id",
    "SELECT a FROM t WHERE b = 1 ORDER BY c",
  ])("and no other one: %s", (text) => {
    expect(verdict(text).kind).toBe("select");
  });
});

test("a name given with AS inside an expression of the ORDER BY of a join needs its table", () => {
  const text = "SELECT a.g AS x FROM t AS a JOIN u AS b ON a.id = b.id GROUP BY a.g ORDER BY COALESCE(MAX(a.n), x, 1)";
  expect(refusal(text)).toContain("table");
});
