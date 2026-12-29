/**
 * The read-only gate: what it lets through is a read and nothing else. Every rule is held in each place it can stand,
 * with every blank and comment between two words, and beside its ordinary neighbours, which pass.
 */
import { describe, expect, test } from "bun:test";
import { refuseWrite } from "../../src/read-only";
import { READING_FUNCTIONS } from "../../src/reading-functions";
import list from "../fixtures/functions.json" with { type: "json" };

/** The texts that pass although none should. */
const passed = (texts: readonly string[]): string[] => texts.filter((text) => refuseWrite(text) === undefined);
/** The texts that are refused although none should be, each with the reason. */
const refused = (texts: readonly string[]): (readonly [string, string | undefined])[] =>
  texts.map((text) => [text, refuseWrite(text)] as const).filter(([, why]) => why !== undefined);

/** What the server takes between two words. */
const BLANKS = [" ", "\n", "\r\n", "\t", "\f", "/**/", "/* ' */", '/*"*/', "/*+ x */", "--\n", "--x\r\n", "-- ' \n"];

test("the queries of AWS's documents pass", () => {
  expect(
    refused([
      "select * from sales;",
      "select top 10 qtysold, sellerid from sales order by qtysold desc, sellerid;",
      "select top 10 * from sales",
      "select distinct catgroup from category order by 1",
      "select listid, listtime, sellerid from listing limit 10 offset 5",
      "with venue_sales as (select venuename, sum(pricepaid) as v from sales, venue group by venuename) select * from venue_sales",
      "with venuecopy(id, name) as (select venueid, venuename from venue), top5 as (select * from venuecopy) select * from top5 order by 1",
      "with recursive john_org(id, name, manager_id, level) as (select id, name, manager_id, 1 from employee where name = 'John' union all select e.id, e.name, e.manager_id, level + 1 from employee e, john_org h where e.manager_id = h.id and level < 4) select distinct id from john_org",
      "select * from (select partname, price from part) pivot (avg(price) for partname in ('P1', 'P2', 'P3'))",
      "select * from count_by_color unpivot (cnt for color in (red, green, blue))",
      "select * exclude (col1, col2) from t",
      "select t.* exclude (a) from t",
      "select eventname, sum(pricepaid) over (partition by eventid order by dateid rows unbounded preceding) from sales",
      "select listagg(sellerid, ', ') within group (order by sellerid) over (partition by dateid) from sales",
      "select percentile_cont(0.6) within group (order by qty) as x from sales",
      "select category, sum(cost) from orders group by grouping sets (category, ())",
      "select category, product, sum(cost) from orders group by rollup(category, product)",
      "select category, product, sum(cost) from orders group by cube(category, product)",
      "select cast(pricepaid as decimal(4,2)) from sales",
      "select pricepaid::numeric(10,2), '2008-02-21'::date, a::character varying(10) from sales",
      "select cast(a as character varying(10)), convert(integer, b) from sales",
      "select case when venuecity = 'New York City' then 'Big Apple' else 'other' end from venue",
      "select date_part(w, listtime), dateadd(day, 30, caldate), extract(month from saletime) from listing",
      "select datediff(qtr, '1998-07-01', current_date), getdate(), sysdate",
      "select json_extract_path_text('{\"a\":1}', 'a')",
      "select c.c_orders[0].o_orderkey, c.c_name from customer_orders_lineitem c, c.c_orders o",
      "select regexp_replace(email, '@.*\\\\.(org|gov|com|edu|ca)$') from users",
      "select * from users where firstname ilike 'a%' escape '\\\\' and userid between 1 and 10",
      "select eventname from event where exists (select 1 from sales where sales.eventid = event.eventid)",
      "select * from sales where qtysold = any (select 3) or qtysold <> all (select 4)",
      "(select * from a) union all (select * from b) intersect select * from c except select * from d",
      "select a.*, b.x from a left join b using (id) full outer join c on (a.id = c.id)",
      "explain select eventid from event",
      "explain verbose select celltime from date",
      "explain (select 1)",
      "explain verbose (select 1)",
      "show databases",
      "SHOW TABLES FROM SCHEMA dev.s1 LIKE '%view' LIMIT 1",
      "show procedure test_sp2(int, varchar)",
      "show search_path",
      'select "table", encoded, diststyle from svv_table_info order by 1',
      'select pg_catalog.version(), "pg_catalog"."version"(), nvl(null, \'x\')',
      "select date '2008-02-21', interval '1 day', timestamp '2008-01-01'",
      "select $x.a from t x where a ~ '^b' and c !~* 'd' and e @ 1 = 2".replace("$x", "x"),
      "select trim(both 'x' from a), position('a' in b), substring(a from 1 for 2) from t",
      'select deleted, update_time, set_id, "set", t.set, b as into from t',
      "select * from f_table as t(a, b) where \u015fehir = 'x' -- the end",
      "/* first */ ( ( select 1 ) ) ; -- behind it\n/* and more */",
    ]),
  ).toEqual([]);
});

test("a read passes with every blank and comment between its words", () => {
  const texts = BLANKS.flatMap((blank) => [
    `${blank}SELECT${blank}count${blank}(${blank}*${blank})${blank}FROM${blank}t${blank};${blank}`,
    `WITH${blank}x${blank}(${blank}a${blank})${blank}AS${blank}(${blank}SELECT${blank}1)${blank}SELECT${blank}a${blank}FROM${blank}x`,
    `EXPLAIN${blank}VERBOSE${blank}SELECT${blank}a${blank}::${blank}numeric${blank}(${blank}1,2${blank})`,
  ]);
  expect(refused(texts)).toEqual([]);
});

describe("a statement is refused", () => {
  test("where its first word is not a read's", () => {
    const words =
      "INSERT UPDATE DELETE MERGE TRUNCATE CREATE DROP ALTER GRANT REVOKE COPY UNLOAD CALL EXECUTE PREPARE DEALLOCATE LOCK VACUUM ANALYZE SET RESET BEGIN START COMMIT END ROLLBACK ABORT CANCEL DECLARE FETCH CLOSE COMMENT REFRESH ATTACH DETACH USE VALUES TABLE DO SELECTX x";
    const texts = words
      .split(" ")
      .flatMap((word) => [
        word,
        `${word} t`,
        `(${word.toLowerCase()} t)`,
        `/* SELECT */ ${word} t`,
        `EXPLAIN ${word} t`,
      ]);
    expect(passed(texts)).toEqual([]);
    expect(passed(["", " ", ";", "()", "-- SELECT 1", "'SELECT'", '"SELECT" 1', "1 SELECT", "EXPLAIN", "?"])).toEqual(
      [],
    );
    expect(passed(["EXPLAIN ANALYZE SELECT 1", "EXPLAIN (ANALYZE) SELECT 1", "EXPLAIN VERBOSE DELETE FROM t"])).toEqual(
      [],
    );
  });

  test("where a word that writes stands in it, in any case and behind any blank", () => {
    const words =
      "INTO INSERT UPDATE DELETE MERGE TRUNCATE CREATE DROP ALTER GRANT REVOKE COPY UNLOAD CALL EXECUTE PREPARE LOCK VACUUM SET";
    const texts = words
      .split(" ")
      .flatMap((word) =>
        BLANKS.flatMap((blank) => [
          `SELECT * ${blank}${word}${blank} x FROM t`,
          `SELECT 'a'${word.toLowerCase()} x FROM t`,
          `SELECT t.as ${word} x FROM t`,
          `SELECT a AS b ${word} x FROM t`,
          `WITH x AS (${word} t) SELECT 1`,
          `WITH x AS (SELECT 1) ${word} t`,
          `SHOW${blank}${word} t`,
        ]),
      );
    expect(passed(texts)).toEqual([]);
    expect(refuseWrite("SELECT * INTO x FROM t")).toContain("holds the word INTO");
  });

  test("where more than blanks and comments follow a semicolon", () => {
    const rests = ["DELETE FROM t", "SELECT 1", ";", "x", "'x'", "/* c */ DROP TABLE t", "-- c\nDROP TABLE t", ")"];
    expect(passed(rests.map((rest) => `SELECT 1;${rest}`))).toEqual([]);
  });

  test("where a quote or a comment does not end, or can end in two places", () => {
    const open = ["'", "'it''s", '"', '"a""', "/*", "/* a", "/*/"].map((rest) => `SELECT 1 ${rest}`);
    const twoWays = [
      String.raw`SELECT '\' INTO x --'`,
      String.raw`SELECT 'a\\\' , 1 , ' b'`,
      String.raw`SELECT "\" FROM t --"`,
      "SELECT 1 /* a /* b */ INTO x -- */",
      "SELECT 1 /* a /* b */ c */",
      "SELECT 1 -- a\rINTO x",
      "SELECT 1 -- a\r",
    ];
    expect(passed([...open, ...twoWays])).toEqual([]);
    expect(refused([String.raw`SELECT 'a\\', 'b\nc', '\\\\'`, String.raw`SELECT "a\\b"`])).toEqual([]);
  });

  test("where a character that no read needs stands outside a string and a name", () => {
    const signs = [..."{}\\`$\0\u0001\u000b\u001f\u007f\u00a0\u2028\u3000\uff1b\u{1f600}\ufeff\u200b"];
    const texts = signs.flatMap((sign) => [`SELECT 1 ${sign} FROM t`, `${sign}SELECT 1`, `SELECT 1 ${sign}`]);
    expect(passed([...texts, "SELECT $1", "SELECT $$x$$", "SELECT $a$ x $a$"])).toEqual([]);
    expect(refused(signs.slice(3).map((sign) => `SELECT '${sign}', "${sign}" /* ${sign} */`))).toEqual([]);
  });

  test("where DISTINCT ON or TOP has a bracket behind it", () => {
    expect(passed(["SELECT DISTINCT ON (a) over(1) FROM t", "SELECT TOP (1) a FROM t", "SELECT top(f(1)) a"])).toEqual(
      [],
    );
  });
});

describe("a call", () => {
  test("of every function of AWS's reference has its side, bare, quoted and behind pg_catalog", () => {
    const entries = Object.entries(list);
    expect(entries.length).toBeGreaterThan(380);
    for (const [name, { reads }] of entries) {
      const own = name.toLowerCase();
      const calls = [`${name}(1)`, `${own} (1)`, `"${own}"(1)`, `pg_catalog.${own}(1)`, `"pg_catalog"."${own}"(1)`];
      const sides = calls.map((call) => refuseWrite(`SELECT ${call}`) === undefined);
      expect([name, sides]).toEqual([name, sides.map(() => reads)]);
      expect(READING_FUNCTIONS.has(name)).toBe(reads);
    }
    expect(READING_FUNCTIONS.size).toBe(entries.filter(([, { reads }]) => reads).length);
  });

  test("of anything else is refused, with every blank before its bracket", () => {
    const names = [
      ...[
        "f",
        "public.f",
        '"f"',
        '"public"."f"',
        "public.count",
        '"COUNT"',
        "dev.pg_catalog.count",
        '"PG_CATALOG".count',
      ],
      ...["exp_x", "\u015f", "f$", "_f", "'x'::f", "nextval", "lo_unlink", "dblink", "query_to_xml", "ml.f"],
    ];
    const texts = BLANKS.flatMap((blank) =>
      names.flatMap((name) => [
        `SELECT ${name}${blank}(1)`,
        `SELECT 1 FROM ${name}${blank}('x')`,
        `SELECT 1 WHERE 1 IN (${name}${blank}(1))`,
        `SELECT 1 LIMIT ${name}${blank}(1)`,
      ]),
    ).filter((text) => !text.includes("::"));
    expect(passed(texts)).toEqual([]);
    expect(refuseWrite("SELECT My_f(1)")).toBe(
      "This statement calls my_f, which is not one of Redshift's own reading functions.",
    );
    // Two lists that look like columns or lengths, with a call in them.
    expect(passed(["SELECT a::f((g(1)))", "SELECT 1 FROM t AS u(g(1))", "SELECT 1 FROM t AS u('x')"])).toEqual([]);
  });

  test("by a word that stands before a bracket for itself is refused where the word is quoted, or out of its place", () => {
    const reserved =
      "IN ANY SOME ALL AND OR NOT ON USING WHERE HAVING WHEN THEN ELSE CASE FROM JOIN SELECT DISTINCT UNION INTERSECT EXCEPT MINUS LIMIT OFFSET BETWEEN LIKE ILIKE IS AS PIVOT UNPIVOT FOR EXISTS";
    const free = "EXPLAIN VERBOSE OVER BY GROUP ROLLUP CUBE SETS EXCLUDE VARYING";
    const quoted = `${reserved} ${free}`
      .split(" ")
      .flatMap((word) => [`SELECT "${word}"(1)`, `SELECT "${word.toLowerCase()}"(1)`, `SELECT s.${word}(1)`]);
    expect(passed(quoted)).toEqual([]);
    expect(passed(free.split(" ").map((word) => `SELECT ${word}(1)`))).toEqual([]);
    const outOfPlace = [
      "SELECT 1 * exclude(1)",
      "SELECT a.b * exclude (1)",
      "SELECT t.by rollup(1)",
      "SELECT t.grouping sets(1)",
    ];
    expect(passed(outOfPlace)).toEqual([]);
  });

  test("by the name of a query is refused unless its columns and its query follow", () => {
    const texts = [
      "WITH x AS (SELECT 1) SELECT x(1)",
      "WITH x AS (SELECT 1) SELECT 1, f(a)",
      "WITH x AS (SELECT 1) SELECT 1, f(a) AS b",
      "WITH x(f(1)) AS (SELECT 1) SELECT 1",
      "SELECT 1, f(a) AS (b)",
    ];
    expect(passed(texts)).toEqual([]);
  });
});

/** The shortest of three runs, since a busy machine can stop any one of them. */
function bestOfThree(work: () => void): number {
  const times = Array.from({ length: 3 }, () => {
    const started = performance.now();
    work();
    return performance.now() - started;
  });
  return Math.min(...times);
}

test("64 KB of what costs the most is read in less than 100 ms, and a megabyte in proportion", () => {
  const parts = [
    "(",
    "'",
    '"',
    "\\",
    "/*",
    "$",
    "-",
    " ",
    "a",
    "a ",
    "f(",
    "a,",
    "AS a(",
    "::a(b,",
    "''",
    "*/",
    "1",
    ".",
    "\r",
  ];
  const slow: unknown[] = [];
  for (const part of parts) {
    for (const head of ["SELECT ", "WITH x(", "SELECT '", "SELECT /*", "WITH "]) {
      const at = (size: number) => head + part.repeat(size / part.length);
      const [small, large] = [at(64 * 1024), at(1024 * 1024)];
      const [first, second] = [bestOfThree(() => refuseWrite(small)), bestOfThree(() => refuseWrite(large))];
      if (first > 100 || second > 1_600) slow.push([head, part, first, second]);
    }
  }
  expect(slow).toEqual([]);
}, 60_000);
