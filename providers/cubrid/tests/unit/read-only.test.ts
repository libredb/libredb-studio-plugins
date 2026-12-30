/**
 * The read-only gate: what it sends is a query and nothing else. Each refusal is held in every place a word can stand,
 * with every blank and comment the server takes between two words, and its ordinary neighbours pass.
 */
import { describe, expect, test } from "bun:test";
import { refuseWrite } from "../../src/read-only";
import callable from "../fixtures/callable.json";
import everyday from "../fixtures/everyday.json";

const sent = (texts: readonly string[]): string[] => texts.filter((text) => refuseWrite(text) === undefined);
const refused = (texts: readonly string[]): (readonly [string, string | undefined])[] =>
  texts.map((text) => [text, refuseWrite(text)] as const).filter(([, refusal]) => refusal !== undefined);

/** What the server takes between two words. */
const BLANKS = [
  " ",
  "\n",
  "\r",
  "\t",
  "/**/",
  "/***/",
  "/* ' */",
  '/*"*/',
  "/* /* */",
  "/*+ ' */",
  "--\n",
  "--x\r",
  "-- ' \n",
  "// ' \n",
  "//+ */ \n",
];

describe("a query passes", () => {
  test("in every ordinary form", () => {
    const texts = [
      ...everyday,
      "select 1;",
      "SELECT 1; -- the end\n/* and this */ ;;",
      "((SELECT 1)) UNION (SELECT 2)",
      "VALUES (1, 2), (3, 4)",
      "SHOW TABLES",
      "DESC emp",
      "EXPLAIN emp",
      "WITH q(a, b) AS (SELECT 1, 2) SELECT * FROM q",
      "SELECT 'NEXT_VALUE', 'it''s; DELETE FROM t', \"UPDATE\", [INTO], `TO` FROM t",
      "SELECT s.CURRENT_VALUE",
      "SELECT REPLACE(a, 'x', 'y'), INSERT(a, 1, 1, 'x'), a.\"INTO\", a.[UPDATE] FROM t a",
      "SELECT a.id FROM a, b WHERE a.id = b.id(+)",
      "SELECT * FROM (SELECT 1) f(a)",
      "SELECT @a, 1 + @a FROM t WHERE a = @b AND @c",
      "SELECT {1, 2}, {SELECT 1}, 0x1F, 0b01, 1.5, .5, 1., 1e5, 1.5E-3, N'ü', X'0a', _utf8'a' FROM t",
      "SELECT 'ü' \"ş\", ünal /* ı */ FROM t -- ı",
      "SELECT a->'$.x', a->>'$.x', a <=> b, a << 1, ~a, a ^ b, !a, a != b, a || b FROM t",
      "SELECT CAST(a AS VARCHAR(20)), CAST(a AS NUMERIC(10, 2)) FROM t",
      "SELECT RANK() OVER (ORDER BY 1), LAG(a) IGNORE NULLS OVER (ORDER BY a), SUM(a) OVER () FROM t",
      "SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY a), MEDIAN(a), GROUP_CONCAT(DISTINCT a ORDER BY a) FROM t",
      "SELECT DATE_ADD(d, INTERVAL 1 DAY), DATE_SUB(d, INTERVAL (1 + 1) DAY) FROM t",
      "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS(a INT PATH '$')) t",
      "SELECT NOW(), PI(), RAND(), RAND(1), TO_CHAR(d), TO_CHAR(d, 'YYYY'), NVL(a, 0), COALESCE(a, b, c) FROM t",
      "SELECT YEAR(d), MONTH(d), DAY(d), HOUR(d), MINUTE(d), SECOND(d), ADD_MONTHS(d, 1) FROM t",
      "SELECT TRUNCATE(a, 2), BIT_LENGTH(a), OCTET_LENGTH(a), DBTIMEZONE(), SESSIONTIMEZONE() FROM t",
      "SELECT SCHEMA_DEF('t'), SERIAL_CURRENT_VALUE(s)",
      "SELECT NTH_VALUE(a, 2) FROM FIRST OVER (ORDER BY a), NTH_VALUE(a, 2) FROM LAST IGNORE NULLS OVER () FROM t",
      "SELECT 1.5f, 1F, .5f, 1.f, 1e3f, $100, $1.5, $.5 FROM t",
      "VALUE (1), (2)",
      "SELECT * FROM (VALUE (1)) t",
      "SELECT over, within FROM t",
      "SELECT a FROM t START WITH a = 1 CONNECT BY PRIOR a = b",
    ];
    expect(refused(texts)).toEqual([]);
  });

  test("with every blank and comment between its words", () => {
    const texts = BLANKS.flatMap((blank) => [
      `${blank}SELECT${blank}A${blank}FROM${blank}T${blank}`,
      `${blank}WITH${blank}X${blank}AS${blank}(${blank}SELECT 1 A)${blank}SELECT${blank}ABS${blank}(${blank}1${blank}) FROM X`,
    ]);
    expect(refused(texts)).toEqual([]);
  });
});

describe("what is no query is refused", () => {
  test("by its first word", () => {
    const words =
      "ALTER ANALYZE BEGIN CALL COMMIT CREATE DEALLOCATE DELETE DO DROP EVALUATE EXECUTE GET GRANT INSERT KILL MERGE PREPARE RENAME REPLACE REVOKE ROLLBACK SAVEPOINT SET TRUNCATE UPDATE USE VACUUM X";
    const texts = words.split(" ").flatMap((word) => [`${word} t`, `${word.toLowerCase()} t`, `(${word} t)`]);
    expect(sent([...texts, "", " ", ";", "-- SELECT 1", "1", "'SELECT'", "[SELECT] 1", "ſELECT 1"])).toEqual([]);
  });

  test("where a word of it changes or stores something, behind every blank", () => {
    const texts = BLANKS.flatMap((blank) => [
      `SELECT a FROM t FOR${blank}UPDATE`,
      `SELECT a FROM t FOR${blank}update${blank}`,
      `WITH q AS (SELECT 1)${blank}DELETE FROM t`,
      `WITH q AS (SELECT 1)${blank}INSERT INTO t SELECT 1`,
      `WITH q AS (SELECT 1)${blank}REPLACE t SELECT 1`,
      `WITH q AS (SELECT 1)${blank}MERGE t`,
      `SELECT a${blank}INTO${blank}x FROM t`,
      `SELECT a${blank}TO${blank}x FROM t`,
      `SELECT s${blank}.${blank}NEXT_VALUE`,
      `SELECT s${blank}.${blank}nextval`,
      `SELECT s${blank}->${blank}NEXT_VALUE`,
      `SELECT o.s${blank}->${blank}[nextval]`,
      `SELECT s->"NEXT_VALUE"`,
      `SELECT o${blank}->${blank}ABS(1)`,
      `SELECT s.[next_value]`,
      `SELECT s."NEXT_VALUE"`,
      `SELECT a FROM t WITH${blank}INCREMENT${blank}FOR a`,
      `SELECT a FROM t WITH${blank}DECREMENT FOR a`,
      `SELECT 1${blank};${blank}DELETE FROM t`,
      `SELECT @a${blank}:=${blank}1`,
      `SELECT * FROM t${blank}@${blank}far`,
      `SELECT * FROM [t]${blank}@far`,
      `SELECT * FROM "t"@far`,
      `SELECT * FROM (t)@far`,
      `SELECT * FROM o${blank}.${blank}values${blank}@far`,
      `SELECT * FROM o${blank}.${blank}SELECT@far, o.any@far`,
      `SELECT made${blank}(${blank})`,
      `SELECT [ABS]${blank}(1)`,
      `SELECT "ABS"(1)`,
      `SELECT dba${blank}.${blank}ABS(1)`,
      `SELECT INCR(a), SERIAL_NEXT_VALUE(s, 1), DECR(a)`,
      `SELECT CLOB_FROM_FILE('x')`,
      `SELECT CHAR_TO_CLOB('x')`,
      `SELECT * FROM DBLINK('x', 'y') AS t(a INT)`,
    ]);
    expect(sent(texts)).toEqual([]);
  });

  test("where its text is not read to an end", () => {
    const texts = [
      "SELECT 'a",
      'SELECT "a',
      "SELECT [a",
      "SELECT `a",
      "SELECT (1",
      "SELECT 1)",
      "SELECT {1)",
      "SELECT ((1)",
      "SELECT 1FROM t",
      "SELECT 1fx",
      "SELECT 1ff",
      "SELECT 0x1Fg",
      "SELECT 0b1f",
      "SELECT 1f(2)",
      "SELECT 1fUPDATE",
      "SELECT \\USD5",
      "SELECT $",
      "SELECT $a",
      "SELECT $ 5",
      "SELECT $-5",
      "SELECT $5x",
      "SELECT $0x1F",
      "SELECT €5",
      "SELECT\u00a01",
      "SELECT 1\u200b",
      "SELECT 1 \u007f",
      "SELECT 1 \u0001",
      "SELECT 1 \u000b",
      "SELECT 1 \ud800",
    ];
    expect(sent(texts)).toEqual([]);
  });

  test("where a comment ends sooner than it seems to", () => {
    expect(
      sent([
        "SELECT 1 /* a /* b */ ; DELETE FROM t */",
        "SELECT 1 -- a\r; DELETE FROM t",
        "SELECT 1; SELECT 2",
        // A closing bracket or backtick is not escaped by a second one.
        "SELECT 1 AS [a]] INTO x [b]",
        "SELECT 1 // a\r FOR UPDATE",
        "SELECT /*+ '*/ made() --'",
      ]),
    ).toEqual([]);
  });
});

describe("the name before a parenthesis", () => {
  const list = (count: number, value: string): string => Array.from({ length: count }, () => value).join(", ");

  test("is refused with every number of arguments a function somebody made answers to", () => {
    const names = Object.entries(callable);
    expect(names.length).toBeGreaterThan(350);
    const texts = names.flatMap(([name, counts]) =>
      counts.flatMap((count) => [
        `SELECT ${name}(${list(count, "1")})`,
        `SELECT ${name}(${list(count, "(SELECT 1)")}) FROM t`,
      ]),
    );
    expect(sent(texts)).toEqual([]);
  });

  test("is refused where a window or an interval is missing", () => {
    expect(
      sent([
        "SELECT RANK()",
        "SELECT RANK() over FROM t",
        "SELECT LAG(1) IGNORE NULLS",
        "SELECT NTILE(1) WITHIN",
        "SELECT NTH_VALUE(1, 1) FROM first",
        "SELECT NTH_VALUE(1, 1) FROM FIRST over",
        "SELECT NTH_VALUE(1, 1) FROM OVER (ORDER BY 1)",
        "SELECT LAG(1, 1) FROM FIRST OVER (ORDER BY 1)",
        "SELECT DATE_ADD(1, 2)",
        "SELECT DATE_ADD(1, INTERVAL 1 DAY, 2)",
        "SELECT DATE_SUB(INTERVAL 1 DAY)",
        "SELECT JSON_TABLE('a', 'b')",
        "SELECT OVER(1)",
        "SELECT COLUMNS(1)",
      ]),
    ).toEqual([]);
  });

  test("is told by its own words", () => {
    expect(refuseWrite("SELECT Made_Up(1)")).toBe("MADE_UP(...) is not a function Studio knows to read only.");
    expect(refuseWrite("SELECT ABS(1, 2)")).toContain("another number of arguments");
    expect(refuseWrite(`SELECT ${"a".repeat(5_000)}(1)`)?.length).toBeLessThan(200);
  });

  test("is counted by its own commas alone", () => {
    expect(refuseWrite("SELECT ABS(COALESCE(1, 2, (SELECT MAX(3), 4)))")).toBeUndefined();
    expect(refuseWrite("SELECT NVL(COALESCE(1, 2))")).toBeDefined();
  });
});

test("a long statement is read in a time that grows with its length alone", () => {
  const texts = [
    `SELECT ${"(".repeat(200_000)}1${")".repeat(200_000)}`,
    `SELECT ${"ABS(1), ".repeat(100_000)}1`,
    `SELECT ${"RANK() OVER (ORDER BY 1), ".repeat(30_000)}1`,
    `SELECT ${"'a''b' ".repeat(100_000)}`,
    `SELECT ${"/* ' */".repeat(100_000)}1`,
    `SELECT ${"JSON_TABLE(".repeat(20_000)}1${")".repeat(20_000)}`,
    `SELECT ${"JSON_TABLE(".repeat(80_000)}'' COLUMNS(1)${")".repeat(80_000)}`,
  ];
  for (const text of texts) {
    const from = performance.now();
    refuseWrite(text);
    expect(performance.now() - from).toBeLessThan(3_000);
  }
});
