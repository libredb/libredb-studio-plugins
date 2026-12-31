/** The ORDER BY and the DISTINCT that Harper answers right without a LIMIT alone, and those it answers wrongly. */
import { describe, expect, test } from "bun:test";
import { verdictOf } from "../../src/gate";
import { pagedStatement } from "../../src/pages";
import { readText } from "../../src/texts";
import { growthOf, QUADRATIC } from "../helpers/growth";
import { refusedIn } from "../helpers/refused";

const verdict = (text: string) => verdictOf(readText(text));
const refusal = (text: string): string => refusedIn(() => verdict(text));
const sent = (text: string): string => pagedStatement(readText(text), verdict(text), { offset: 50, limit: 51 });

describe("a SELECT that Harper answers wrongly with a LIMIT is sent without one", () => {
  test.each([
    "SELECT DISTINCT a FROM t",
    "SELECT unique a FROM t WHERE b = 1",
    "SELECT DISTINCT a.b FROM t AS a JOIN u ON a.c = u.c",
    "SELECT DISTINCT a AS x, COUNT(*) AS n FROM t GROUP BY a ORDER BY a, 1",
    "SELECT a AS x FROM t ORDER BY x",
    "SELECT a x FROM t ORDER BY X DESC",
    "SELECT COALESCE(a, 1) x, b FROM t ORDER BY b, x DESC NULLS LAST",
    "SELECT a AS x FROM t ORDER BY a",
    "SELECT a AS x FROM t WHERE b = 1 ORDER BY (a) DESC",
    "SELECT Town AS town FROM t ORDER BY town",
    "SELECT `first name` AS first_name FROM t ORDER BY first_name",
    "SELECT `a,b` FROM t ORDER BY `a,b`",
    "SELECT (UPPER(a)) FROM t ORDER BY upper(t.a)",
    "SELECT a, UPPER(b) AS x, LENGTH(b) FROM t ORDER BY a, x",
    "SELECT a AS b, b AS c FROM t ORDER BY b",
    "SELECT a, a AS x FROM t ORDER BY t.a",
    "SELECT a FROM t ORDER BY a IS NULL",
    "SELECT `a é` AS `x y` FROM t ORDER BY `x y`",
    "SELECT UPPER(a) AS x FROM t WHERE b = 1 ORDER BY UPPER(a)",
    "SELECT UPPER(a) FROM t ORDER BY c, upper(a)",
    "SELECT UPPER(a) AS a FROM t ORDER BY UPPER(a)",
    "SELECT a AS upper FROM t ORDER BY UPPER(a)",
    "SELECT * FROM t ORDER BY a + 1",
  ])("%s", (text) => {
    expect(sent(text)).toBe(text);
  });

  test.each([
    ["LIMIT 5", [0, 5]],
    ["LIMIT 5 OFFSET 2", [2, 7]],
    ["LIMIT 5.7 OFFSET 2.9", [2, 7]],
    ["OFFSET 2", [2, Number.POSITIVE_INFINITY]],
    ["OFFSET 2 ROWS FETCH NEXT 5 ROWS ONLY", [2, 7]],
  ])("and its own %s is left to the package", (bound, whole) => {
    for (const text of ["SELECT DISTINCT a FROM t", "SELECT a AS x FROM t ORDER BY x DESC"]) {
      expect(sent(`${text} ${bound}`)).toBe(text);
      const { skips, whole: found } = verdict(`${text} ${bound}`);
      expect([found?.from, found?.to]).toEqual([...whole]);
      expect(skips).toBeUndefined();
    }
  });

  test("and a TOP in it is refused", () => {
    expect(refusal("SELECT DISTINCT TOP 5 a FROM t")).toContain("Write a LIMIT at the end");
    expect(refusal("SELECT TOP (5) a AS x FROM t ORDER BY x")).toContain("Write a LIMIT at the end");
    expect(verdict("SELECT TOP 5 a FROM t ORDER BY a").kind).toBe("select");
  });
});

test.each([
  "SELECT a, b FROM t WHERE c = 1 ORDER BY a, t.b DESC",
  "SELECT a AS a FROM t ORDER BY a",
  "SELECT a AS x FROM t WHERE b = 1 ORDER BY t.a DESC, 1",
  "SELECT a, UPPER(b) AS x FROM t ORDER BY a",
  "SELECT UPPER(b), a, c AS y FROM t WHERE c = 1 ORDER BY t.a DESC, d",
  "SELECT UPPER(a) AS x, LENGTH(a) AS y FROM t WHERE b = 1 ORDER BY UPPER(a), LENGTH(a) DESC, 2 DESC",
  "SELECT a, MAX(b) - MIN(b) AS d, UPPER(a) FROM t GROUP BY a ORDER BY MAX(b) - MIN(b)",
  "SELECT a, COUNT(*) AS n, COUNT(DISTINCT t.b) AS m FROM t GROUP BY a ORDER BY UPPER(a)",
  "SELECT a, MAX(b + 1) AS m, SUM(b) AS n FROM t GROUP BY a ORDER BY SUM(b)",
  "SELECT a, SUM(b) AS n FROM t GROUP BY a ORDER BY (SUM(b))",
  "SELECT a, SUM(b) AS n FROM t GROUP BY a ORDER BY COUNT(*)",
  "SELECT a, COUNT(*) FROM t GROUP BY a ORDER BY COUNT(*) DESC",
  "SELECT a, COUNT(*), SUM(b) FROM t GROUP BY a ORDER BY SUM(b)",
  "SELECT a, COUNT(*) AS n FROM t GROUP BY a ORDER BY SUM(b)",
  "SELECT a, SUM(b) FROM t GROUP BY a ORDER BY COUNT(*)",
  "SELECT a, SUM(b * c) AS m, COUNT(*) AS n FROM t GROUP BY a ORDER BY count(*) DESC",
  "SELECT a, SUM(b * c) AS m, SUM(t.b) AS n FROM t GROUP BY a ORDER BY SUM(t.b)",
  "SELECT a, MAX(b * c) AS m, SUM(b * c) AS n FROM t GROUP BY a ORDER BY SUM(b * c) DESC",
  "SELECT `offset`, t.distinct FROM t ORDER BY `offset`",
  "SELECT UPPER(a) AS x FROM t WHERE b = 1 ORDER BY UPPER(t.a) DESC, 1",
  "SELECT a AS x FROM t ORDER BY 1",
  "SELECT `a b` FROM t ORDER BY `a b`",
  "SELECT a + b, `a`.* FROM t ORDER BY b",
  "SELECT a AS x, COUNT(*) AS n FROM t GROUP BY a ORDER BY n",
  "SELECT COUNT(DISTINCT a) AS n FROM t",
  "SELECT a.b AS x FROM t AS a JOIN u ON a.c = u.c ORDER BY x",
  "SELECT 1 AS n",
])("any other SELECT keeps its LIMIT: %s", (text) => {
  expect(sent(text)).toBe(`${text} LIMIT 101`);
});

describe("an aggregate inside an expression, which Harper works out from the rows of the LIMIT", () => {
  test.each([
    "SELECT ROUND(AVG(a), 1) AS a FROM t",
    "SELECT COUNT(*) AS n, MAX(a) - MIN(a) FROM t WHERE b = 1",
    "SELECT COALESCE(SUM(a), 0) AS a FROM t ORDER BY 1",
  ])("is sent without one: %s", (text) => {
    expect(sent(text)).toBe(text);
    expect(sent(`${text} LIMIT 5`)).toBe(text);
    expect(verdict(`${text} LIMIT 5 OFFSET 1`).whole).toMatchObject({ from: 1, to: 6 });
  });

  test.each([
    "SELECT SUM(a * b), COUNT(DISTINCT a) FROM t",
    "SELECT ROUND(AVG(t.a), 1) FROM t JOIN u ON t.b = u.b",
    "SELECT b, ROUND(AVG(a), 1) FROM t GROUP BY b",
  ])("keeps it where Harper is right with it: %s", (text) => {
    expect(sent(text)).toBe(`${text} LIMIT 101`);
  });

  test("keeps its TOP, with which Harper is right", () => {
    expect(sent("SELECT TOP 5 ROUND(AVG(a), 1) FROM t")).toBe("SELECT TOP 5 ROUND(AVG(a), 1) FROM t");
  });
});

describe("a list of values alone, which Harper answers with no row", () => {
  test.each([
    "SELECT 1 FROM t",
    "SELECT 'x' AS kind, 1 + 1 FROM t LIMIT 5",
    "SELECT UPPER('a') AS a FROM t ORDER BY 1",
    "SELECT DISTINCT CURRENT_DATE AS d, null AS n FROM t",
    "SELECT CAST(1 AS INT) AS n FROM t",
    "SELECT CASE WHEN 1 = 1 AND NOT 2 = 3 THEN 'a' END FROM t",
    "SELECT CONVERT(INT, '1') AS n, CAST('a' AS VARCHAR(5)) FROM t",
    "SELECT COUNT(1) FROM t",
    "SELECT COUNT(1) + 1 AS n, SUM(2), 7 FROM t",
  ])("is refused: %s", (text) => {
    expect(refusal(text)).toContain("Write a column of the table beside them");
  });

  test.each([
    "SELECT 1",
    "SELECT CAST(a AS INT) FROM t",
    "SELECT CONVERT(INT, a) FROM t",
    "SELECT COUNT(*) FROM t",
    "SELECT COUNT(1), SUM(a) FROM t",
    "SELECT COUNT(1) FROM t WHERE a = 1",
    "SELECT 1 FROM t WHERE a = 1",
    "SELECT 1 AS one, a FROM t",
    "SELECT * FROM t",
    "SELECT 1 AS one, * FROM t",
    "SELECT ABS(a) FROM t",
    "SELECT 1 FROM t AS a JOIN u ON a.c = u.c",
  ])("and no other one: %s", (text) => {
    expect(verdict(text).kind).toBe("select");
  });
});

describe("an order by a column that an aggregate of the list counts too", () => {
  test.each([
    "SELECT COUNT(a), a FROM t GROUP BY a ORDER BY a",
    "SELECT SUM(t.a) AS n, b, a FROM t WHERE c = 1 GROUP BY a, b ORDER BY b, a DESC",
    "SELECT b, COUNT(DISTINCT a) AS n, t.a FROM t GROUP BY b, a ORDER BY t.a",
    "SELECT a, COUNT(a) AS n FROM t GROUP BY a ORDER BY t.a",
    "SELECT a, t.b, a AS x FROM t GROUP BY a, b ORDER BY t.a",
    "SELECT COUNT(x.a) AS n, x.a FROM t AS x JOIN u ON x.c = u.c GROUP BY x.a ORDER BY x.a",
    "SELECT COUNT(x.a) AS n, x.a FROM t AS x JOIN u ON x.c = u.c GROUP BY x.a ORDER BY a",
    "SELECT COUNT(Ab) AS n, Ab AS ab FROM t GROUP BY Ab ORDER BY Ab",
    "SELECT COUNT(a) AS n, x.a FROM t AS x JOIN u ON x.c = u.c GROUP BY x.a ORDER BY x.a",
  ])("is refused where the column does not stand first in the same words: %s", (text) => {
    expect(refusal(text)).toContain("Put the column in front of them, and write it in ORDER BY as it stands there");
  });

  test.each([
    "SELECT a, COUNT(a) AS n FROM t GROUP BY a ORDER BY a",
    "SELECT t.a, COUNT(a) AS n FROM t GROUP BY t.a ORDER BY t.a DESC",
    "SELECT t.a, COUNT(*) AS n FROM t GROUP BY t.a ORDER BY a",
    "SELECT COUNT(*) AS n, a FROM t GROUP BY a ORDER BY a",
    "SELECT COUNT(b) AS n, a FROM t GROUP BY a ORDER BY a",
    "SELECT SUM(a * 2) AS n, a FROM t GROUP BY a ORDER BY a",
    "SELECT COUNT(a) AS n FROM t GROUP BY a ORDER BY a",
    "SELECT COUNT(a) AS n, SUM(a) AS m FROM t GROUP BY a ORDER BY a",
    "SELECT COUNT(a) AS n, a AS x FROM t GROUP BY a ORDER BY x",
    "SELECT COUNT(u.a) AS n, x.a FROM t AS x JOIN u ON x.c = u.c GROUP BY x.a ORDER BY x.a",
    "SELECT x.a, COUNT(u.b) AS n FROM t AS x JOIN u ON x.c = u.c GROUP BY x.a ORDER BY a",
  ])("is sent else: %s", (text) => {
    expect(sent(text)).toBe(`${text} LIMIT 101`);
  });
});

describe("a name given with AS", () => {
  test.each([
    "SELECT a, MIN(b) AS low, MAX(b) AS b FROM t GROUP BY a ORDER BY b DESC",
    "SELECT b AS net, b * c AS b FROM t ORDER BY b",
    "SELECT x.a AS one, u.a AS a FROM t AS x JOIN u ON x.c = u.c ORDER BY a",
  ])("is refused in an ORDER BY where a column in front of it has the name: %s", (text) => {
    expect(refusal(text)).toContain("Give it a name that no column has");
  });

  test.each([
    "SELECT a AS x, COUNT(*) AS n FROM t WHERE c = 1 GROUP BY x",
    "SELECT a, UPPER(b) AS `u v`, COUNT(*) AS n FROM t GROUP BY a, `u v`",
  ])("is refused in a GROUP BY: %s", (text) => {
    expect(refusal(text)).toContain("as in GROUP BY UPPER(name)");
  });

  test.each([
    "SELECT a, COUNT(*) AS n FROM t GROUP BY a HAVING n > 1",
    "SELECT a, SUM(b) AS n FROM t WHERE c = 1 GROUP BY a HAVING COUNT(*) > 1 AND (N < 9) ORDER BY a",
  ])("is refused in a HAVING: %s", (text) => {
    expect(refusal(text)).toContain("as in HAVING COUNT(*) > 1");
  });

  test.each([
    "SELECT a, MAX(b) AS b FROM t GROUP BY a ORDER BY b",
    "SELECT a, MAX(b) AS b, MIN(b) AS low FROM t GROUP BY a ORDER BY b DESC",
    "SELECT UPPER(a) AS a, COUNT(*) AS n FROM t GROUP BY a",
    "SELECT Ab AS ab, COUNT(*) AS n FROM t GROUP BY Ab",
    "SELECT a, SUM(b) AS b FROM t GROUP BY a HAVING SUM(b) > 1 AND a > 2",
    "SELECT a, COUNT(*) AS n FROM t GROUP BY a HAVING COUNT(*) > 1",
  ])("is sent else: %s", (text) => {
    expect(sent(text)).toBe(`${text} LIMIT 101`);
  });
});

describe("an order by a number behind a GROUP BY of an expression", () => {
  const grouped = (order: string) => `SELECT UPPER(a) AS u, COUNT(*) AS n FROM t GROUP BY UPPER(a) ORDER BY ${order}`;

  test("is refused where it is the one of an expression", () => {
    expect(refusal(grouped("1"))).toContain("as in ORDER BY UPPER(name)");
  });

  test.each(["u", "2 DESC", "UPPER(a)", "UPPER(a), 1"])("is sent else: %s", (order) => {
    expect(sent(grouped(order))).toBe(`${grouped(order)} LIMIT 101`);
  });
});

describe("an everyday SELECT is never refused for its order", () => {
  const LISTS = [
    "*",
    "name",
    "name, age, country",
    "t.name, t.age",
    "age, name AS name",
    "id, country AS land, name",
    "UPPER(country) AS land, name",
    "LENGTH(country), age * 2, name",
    "UPPER(country), LENGTH(country) AS l, IF(age > 3, 1, 0) AS old, name",
    "'x' AS kind, 1 AS one, name",
    "`first name`, `a,b`, `5`, name",
    "DISTINCT name",
    "DISTINCT country, UPPER(country) AS land, name",
  ];

  test.each(LISTS)("by a column: SELECT %s", (list) => {
    for (const where of ["", " WHERE age > 5", " WHERE age > 5 AND country IN ('a', 'b') OR name LIKE 'a%'"]) {
      for (const order of ["name", "name DESC", "t.name ASC", "`name` DESC", "country, name", "id DESC NULLS LAST"]) {
        for (const bound of ["", " LIMIT 10", " LIMIT 10 OFFSET 20"]) {
          expect(verdict(`SELECT ${list} FROM dev.t${where} ORDER BY ${order}${bound}`).kind).toBe("select");
        }
      }
    }
  });

  // Studio sends no ORDER BY of its own: a click on the head of a column, a filter and an export read the loaded rows.
  test.each([
    "SELECT * FROM `dev`.`t`;",
    "SELECT COUNT(*) AS row_count\nFROM `dev`.`t`;",
    "SELECT COUNT(*) AS total FROM `dev`.`t`",
    "SELECT COUNT(*) AS total_count, COUNT(`a b`) AS non_null_count, COUNT(DISTINCT `a b`) AS distinct_count, MIN(`a b`) AS min_value, MAX(`a b`) AS max_value FROM `dev`.`t`",
    "SELECT COUNT(*) AS null_count FROM `dev`.`t` WHERE `a b` IS NULL",
    "SELECT `id`, `a b`, `a,b` FROM `dev`.`t`",
    "SELECT `id`, COUNT(*) AS `key_rows` FROM `dev`.`t` WHERE `id` IN (1, 'b') GROUP BY `id`",
  ])("as Studio writes it: %s", (text) => {
    expect(verdict(text)).toMatchObject({ kind: "select", bounded: false });
  });
});

describe("an ORDER BY by an expression that Harper takes for another one", () => {
  test.each([
    "SELECT UPPER(a) AS x, b FROM t ORDER BY LOWER(b)",
    "SELECT LENGTH(a) AS l, UPPER(a) AS u FROM t ORDER BY UPPER(a)",
    "SELECT LENGTH(a) AS l, UPPER(a) AS u FROM t WHERE b = 1 ORDER BY UPPER(a), 2",
    "SELECT LENGTH(a), UPPER(a) FROM t ORDER BY LENGTH(a), UPPER(a) DESC",
    "SELECT LENGTH(a), UPPER(a) FROM t ORDER BY LENGTH(a), UPPER(a) DESC, 2",
    "SELECT LENGTH(a), UPPER(a) FROM t ORDER BY LENGTH(a), UPPER(a), 1",
    "SELECT DISTINCT 1 AS one, a FROM t ORDER BY a + 1",
    "SELECT UPPER(a), b FROM t ORDER BY (b)",
    "SELECT a, MAX(b + 1) AS n FROM t GROUP BY a ORDER BY UPPER(a)",
    "SELECT UPPER(t.a), UPPER(u.a) FROM t JOIN u ON t.b = u.b ORDER BY UPPER(u.a)",
    "SELECT UPPER(name), UPPER(Name) FROM t ORDER BY UPPER(Name)",
    "SELECT CONCAT(a, 'x'), CONCAT(a, 'X') FROM t ORDER BY CONCAT(a, 'X')",
    "SELECT CONCAT(a, 'b'), CONCAT(a, b) FROM t ORDER BY CONCAT(a, b)",
  ])("is refused with the place to give it: %s", (text) => {
    expect(refusal(text)).toContain("Write the one to order by in front of the others.");
  });

  test.each([
    "SELECT a AS x FROM t WHERE b = 1 ORDER BY UPPER(x)",
    "SELECT a AS x FROM t ORDER BY X + 0 DESC",
    "SELECT a AS `x y` FROM t ORDER BY b, LOWER(`x y`)",
    "SELECT a AS x FROM t WHERE b = 1 ORDER BY (x)",
  ])("is refused where it holds a name given with AS: %s", (text) => {
    expect(refusal(text)).toContain("ORDER BY UPPER(dog.name), without brackets around it");
  });

  test.each([
    "SELECT a, SUM(b * c) AS m FROM t GROUP BY a ORDER BY COUNT(*) DESC",
    "SELECT a, SUM(b * c) AS m FROM t WHERE d = 1 GROUP BY a ORDER BY a, AVG(b)",
    "SELECT a, SUM(b * c) AS m, COUNT(*) AS n FROM t GROUP BY a ORDER BY SUM(b * c) / COUNT(*) DESC",
    "SELECT a, SUM(b * c) AS m, SUM(b) AS n FROM t GROUP BY a ORDER BY ABS(SUM(b))",
    "SELECT a, SUM(b * c) AS m, SUM(b) AS n FROM t GROUP BY a ORDER BY 1 + (SUM(b))",
    "SELECT a, SUM(b * c) AS m, SUM(b) AS n FROM t GROUP BY a ORDER BY ((SUM(b)))",
    "SELECT a, SUM(b * c) AS m, SUM(b) AS n FROM t GROUP BY a ORDER BY SUM(t.b)",
    "SELECT a, SUM(t.b * t.c) AS m FROM t GROUP BY a ORDER BY SUM(b * c)",
    "SELECT a, SUM(b * c) AS m, SUM(b) - SUM(c) AS n FROM t GROUP BY a ORDER BY SUM(b) - SUM(c)",
    "SELECT a, COUNT(*) FROM t GROUP BY a ORDER BY SUM(b)",
    "SELECT a, count( * ), SUM(b) FROM t WHERE c = 1 GROUP BY a ORDER BY SUM(t.b) DESC",
    "SELECT a, COUNT(*) FROM t GROUP BY a ORDER BY 1 + COUNT(*)",
  ])("is refused with an aggregate that the list does not have in the same words: %s", (text) => {
    expect(refusal(text)).toContain("Put the aggregate into the list and order by it alone");
  });

  const many = (part: string, times: number) => Array.from({ length: times }, () => part).join(",");
  const numbered = (times: number) => Array.from({ length: times }, (_, at) => `c${at}`).join(",");
  test.each([
    ["columns", 6_000, (size: number) => `SELECT ${many("a", size)} FROM t WHERE b = 1 ORDER BY ${many("a", size)}`],
    [
      "columns of different names",
      2_000,
      (size: number) => `SELECT ${numbered(size)} FROM t WHERE b = 1 ORDER BY ${numbered(size)}`,
    ],
    ["brackets", 12_500, (size: number) => `SELECT a FROM t ORDER BY ${"(".repeat(size)}a${")".repeat(size)}`],
    [
      "aggregates",
      2_000,
      (size: number) =>
        `SELECT a, MAX(b + 1), ${many("SUM(b)", size)} FROM t GROUP BY a ORDER BY ${many("SUM(b)", size)}`,
    ],
  ])("is read once in a text of any length: %s", (_, size, textOf) => {
    expect(growthOf((times) => expect(verdict(textOf(times)).kind).toBe("select"), size)).toBeLessThan(QUADRATIC);
  });
});

describe("an ORDER BY that Harper loses behind a WHERE", () => {
  test.each([
    "SELECT a AS x FROM t WHERE b = 1 ORDER BY x",
    "SELECT a, b x FROM t WHERE b = 1 ORDER BY a, X DESC LIMIT 5",
    "SELECT a FROM t WHERE b = 1 ORDER BY 1 DESC",
    "SELECT * FROM t WHERE b = 1 ORDER BY 1",
    "SELECT * FROM t WHERE b = 1 ORDER BY 2",
    "SELECT a AS `x y` FROM t WHERE b = 1 ORDER BY `x y`",
    "SELECT a, b FROM t WHERE b = 1 ORDER BY a, 2",
    "SELECT a, UPPER(b) FROM t WHERE b = 1 ORDER BY UPPER(b), 1",
    "SELECT Town AS town FROM t WHERE b = 1 ORDER BY town",
    "SELECT `first name` AS first_name FROM t WHERE b = 1 ORDER BY first_name",
    "SELECT DISTINCT a AS x FROM t WHERE b = 1 ORDER BY x",
    "SELECT a AS x, COUNT(*) AS n FROM t WHERE b = 1 GROUP BY a ORDER BY x",
    "SELECT a, COUNT(*) AS n FROM t WHERE b = 1 GROUP BY a ORDER BY n, 1",
    "SELECT a.b AS x FROM t AS a JOIN u ON a.c = u.c WHERE a.b = 1 ORDER BY x",
    "SELECT a.b FROM t AS a JOIN u ON a.c = u.c WHERE a.b = 1 ORDER BY 1",
  ])("is refused with the spelling that it reads: %s", (text) => {
    expect(refusal(text)).toContain("ORDER BY dog.name");
    expect(refusal(text)).toContain("ORDER BY UPPER(name), and put it in front");
  });

  test("is read with the column and the expression that the refusal names", () => {
    expect(verdict("SELECT UPPER(a) AS a FROM t WHERE b = 1 ORDER BY t.a DESC").kind).toBe("select");
    expect(verdict("SELECT a AS b, b AS c FROM t WHERE b = 1 ORDER BY t.b").kind).toBe("select");
    expect(verdict("SELECT UPPER(a) FROM t WHERE b = 1 ORDER BY UPPER(a) DESC").kind).toBe("select");
  });

  test("is no matter in the one row of an aggregate without a GROUP BY", () => {
    expect(verdict("SELECT COUNT(*) AS n FROM t WHERE a = 1 ORDER BY n").grouped).toBeUndefined();
  });

  test("is asked about where it names an aggregate", () => {
    const grouped = (order: string, where = "WHERE b = 1 AND t.`c d` > 2") =>
      verdict(`SELECT a, 1 + max(b) AS n FROM t ${where} GROUP BY a ORDER BY ${order}`)
        .grouped?.map(({ value }) => value)
        .join(" ");
    expect(grouped("n DESC")).toBe("WHERE b = 1 AND t . c d > 2");
    expect(grouped("a, 2")).toBe("WHERE b = 1 AND t . c d > 2");
    expect([grouped("a"), grouped("1 + max(b)"), grouped("n", ""), grouped("2", "")]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

test("two columns of one name are refused where the answer cannot tell that one is lost", () => {
  for (const text of [
    "SELECT DISTINCT n, h * 2 AS n FROM t",
    "SELECT DISTINCT n, n FROM t",
    "SELECT DISTINCT UPPER(a), LENGTH(a) FROM t",
    "SELECT 1 + id * 2, *, id > 9 FROM t",
    "SELECT *, a AS x, b AS x FROM t",
  ]) {
    expect(refusal(text)).toContain("Give each one a name of its own with AS");
  }
  for (const text of [
    "SELECT DISTINCT a.id, b.id FROM t AS a JOIN u AS b ON a.id = b.id",
    "SELECT DISTINCT n, UPPER(a) FROM t",
    "SELECT *, id > 9 FROM t",
    "SELECT n, n FROM t",
    "SELECT *, UPPER(a) AS u, LENGTH(a) AS l FROM t",
  ]) {
    expect(verdict(text).kind).toBe("select");
  }
});

test("a NULL in the list is an expression that Harper can order by", () => {
  expect(refusal("SELECT NULL AS k, n + 0 AS m FROM t ORDER BY n + 0")).toContain("in front of the others");
  expect(verdict("SELECT n + 0 AS m, NULL AS k FROM t ORDER BY n + 0").kind).toBe("select");
  expect(verdict("SELECT NULL AS k, n FROM t ORDER BY n").kind).toBe("select");
});

test("a GROUP BY of a column behind its table is no name given with AS", () => {
  expect(verdict("SELECT COUNT(*) AS t FROM t GROUP BY t.a").kind).toBe("select");
});

describe("an order by an expression behind a COUNT(*) without a name", () => {
  const text = (list: string, order: string) => `SELECT ${list} FROM t GROUP BY YEAR(a) ORDER BY ${order}`;

  test("is refused, and sent with the expression in front", () => {
    for (const list of ["COUNT(*), YEAR(a)", "COUNT(*), YEAR(a) AS y, SUM(b) AS n"]) {
      for (const order of ["YEAR(a)", "YEAR(a) DESC, COUNT(*)", "COUNT(*), YEAR(a)", "COUNT(*), YEAR(a), 2"]) {
        expect(refusal(text(list, order))).toContain("in front of the others");
      }
    }
    expect(refusal(text("SUM(b * 2), YEAR(a)", "SUM(b * 2), YEAR(a), 2"))).toContain("in front of the others");
    for (const list of ["YEAR(a), COUNT(*)", "COUNT(*) AS n, YEAR(a)", "SUM(b), YEAR(a)"]) {
      expect(verdict(text(list, "YEAR(a) DESC")).kind).toBe("select");
    }
  });
});
