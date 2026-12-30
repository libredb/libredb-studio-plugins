/** The terms of a HAVING and of an ON that are sent, which are the ones that were compared, and that no other is. */
import { describe, expect, test } from "bun:test";
import { verdictOf } from "../../src/gate";
import { readText } from "../../src/texts";
import { refusedIn } from "../helpers/refused";

const verdict = (text: string, isBefore54 = false) => verdictOf(readText(text), isBefore54);
const refusal = (text: string): string => refusedIn(() => verdict(text));

describe("a HAVING", () => {
  const grouped = (having: string, where = "") =>
    `SELECT a, COUNT(*) AS n FROM t${where} GROUP BY a HAVING ${having} ORDER BY a`;
  const joined = (having: string, group = "x.a") =>
    `SELECT x.a, COUNT(*) AS n FROM t AS x JOIN u AS y ON x.c = y.c GROUP BY ${group} HAVING ${having}`;

  test.each([
    grouped("COUNT(*) > 1"),
    grouped("count(DISTINCT b) <> 1 AND SUM(b) <= -2.5 OR AVG(t.b) >= 3"),
    grouped("(MIN(b) < 3) AND ((MAX(b) != 4 OR COUNT(b) = 2))"),
    grouped("COUNT(*) BETWEEN 1 AND 3 AND SUM(b) IN (1, -2, 3)"),
    grouped("a = 'x'"),
    grouped("t.a > 1 AND `a` IN (2, 3)"),
    grouped("a BETWEEN 'b' AND 'c' OR a = TRUE"),
    grouped("MIN(b) > 3 AND a = 'Oslo'"),
    grouped("MIN(b) = 'x'", " WHERE id > 0"),
    grouped("COUNT(*) > 1").replace("GROUP BY a", "GROUP BY a, YEAR(b)"),
    joined("x.a = 1 AND SUM(y.b) > 2"),
    joined("COUNT(*) > 1", "x.a, y.b"),
    "SELECT COUNT(*) AS n FROM t HAVING COUNT(*) > 1",
    "SELECT a FROM t GROUP BY a HAVING COUNT(*) > 1 LIMIT 5",
  ])("is sent: %s", (text) => {
    expect(verdict(text).kind).toBe("select");
    expect(verdict(text, true).kind).toBe("select");
  });

  test.each([
    grouped("YEAR(b) > 2015"),
    grouped("ROUND(AVG(b), 1) > 2"),
    grouped("SUM(b) + COUNT(*) > 2"),
    grouped("SUM(b * 2) > 2"),
    grouped("SUM(b) > SUM(c)"),
    grouped("SUM(b) > a"),
    grouped("a = b"),
    grouped("b = 1"),
    grouped("A = 1"),
    grouped("UPPER(a) = 'X'"),
    grouped("NOT COUNT(*) = 1"),
    grouped("COUNT(*) NOT IN (1, 2)"),
    grouped("a NOT BETWEEN 1 AND 2"),
    grouped("a IS NOT NULL"),
    grouped("a LIKE 'x%'"),
    grouped("a == 1"),
    grouped("a !== 1"),
    grouped("a"),
    grouped("a IN (1, 'x')"),
    grouped("a BETWEEN 1 AND 'x'"),
    grouped("a = 1 + 1"),
    grouped("5 = COUNT(*)"),
    grouped("COUNT(*) = 'x'"),
    grouped("SUM(b) = TRUE"),
    grouped("SUM(DISTINCT b) > 1"),
    grouped("SUM(*) > 1"),
    grouped("MEDIAN(b) > 1"),
    grouped("(COUNT(*)) > 1"),
    joined("x.a = 1", "x.a, y.b"),
    joined("y.a = 1"),
  ])("is refused: %s", (text) => {
    expect(refusal(text)).toContain("A HAVING takes");
    expect(refusal(text)).toContain("WHERE");
  });

  test("of a MIN or a MAX beside a text needs a WHERE, whatever stands beside it", () => {
    expect(refusal(grouped("COUNT(*) > 1 AND MAX(b) IN ('x', 'y')"))).toContain("as in WHERE id > 0");
    expect(verdict(grouped("COUNT(*) > 1 AND MAX(b) = 'x'", " WHERE c > 1")).losesGroups).toBeTrue();
    expect(verdict(grouped("MIN(b) > 3 AND a = 'Oslo'", " WHERE c > 1")).losesGroups).toBeFalse();
  });
});

describe("an ON", () => {
  const joined = (on: string, kind = "LEFT JOIN", behind = "") =>
    `SELECT x.a FROM t AS x ${kind} s.u AS y ON ${on}${behind}`;

  test.each([
    joined("x.c = y.c"),
    joined("y.c = x.c", "RIGHT JOIN"),
    joined("(x.c = y.c AND x.d = y.d)", "INNER JOIN"),
    joined("x.c = y.c AND y.b > -3 AND x.b <> 'x' AND (y.d IN (1, 2)) AND x.e BETWEEN 1 AND 2 AND y.f = TRUE"),
    joined("x.c = y.c AND NOT y.b IS NULL", "JOIN", " WHERE x.a = 1 OR y.b IS NOT NULL"),
    joined("x.c = y.c", "JOIN", " LEFT OUTER JOIN v AS z ON z.c = y.c AND x.b = 1 GROUP BY x.a"),
    joined("x.c = y.c", "JOIN", ", w JOIN v AS z ON z.c = w.c LIMIT 3"),
    "SELECT t.a FROM t JOIN s.u ON t.c = u.c ORDER BY t.a",
    "SELECT x.a FROM t x JOIN t y ON x.c = y.c",
  ])("is sent: %s", (text) => {
    expect(verdict(text).kind).toBe("select");
    expect(verdict(text, true).kind).toBe("select");
  });

  test.each([
    joined("x.c = y.c OR x.d = y.d"),
    joined("x.c = y.c AND (y.b = 1 OR y.b = 2)"),
    joined("x.c < y.c"),
    joined("x.c == y.c"),
    joined("x.c = y.c AND x.b < y.b"),
    joined("y.b = 1"),
    joined("x.c = x.d"),
    joined("x.c = z.c"),
    joined("x.c = y.c + 1"),
    joined("UPPER(x.c) = y.c"),
    joined("x.c = y.c AND ABS(y.b) = 1"),
    joined("x.c = y.c AND y.b IS NOT NULL"),
    joined("x.c = y.c AND y.b IS NULL"),
    joined("x.c = y.c AND NOT y.b = 1"),
    joined("x.c = y.c AND y.b LIKE 'x%'"),
    joined("x.c = y.c AND y.b NOT IN (1, 2)"),
    joined("x.c = y.c AND 1 = y.b"),
    joined("x.c = y.c AND y.b"),
    joined("x.c = y.c AND"),
    joined("x.c = y.c", "JOIN", " JOIN v AS z ON x.d = y.d"),
  ])("is refused: %s", (text) => {
    expect(refusal(text)).toContain("An ON takes");
  });
});

test("a RIGHT JOIN and a FULL JOIN are sent as the first join alone", () => {
  const chain = (first: string, second: string) =>
    `SELECT x.a FROM t AS x ${first} u AS y ON x.c = y.c ${second} v AS z ON y.d = z.d`;
  for (const [first, second] of [
    ["JOIN", "RIGHT JOIN"],
    ["LEFT JOIN", "right outer join"],
    ["LEFT JOIN", "FULL OUTER JOIN"],
    ["JOIN", "OUTER JOIN"],
    ["RIGHT JOIN", "RIGHT JOIN"],
  ] as const) {
    expect(refusal(chain(first, second))).toContain("as the first join");
  }
  expect(refusal("SELECT x.a FROM t AS x, u AS y RIGHT JOIN v AS z USING (d)")).toContain("as the first join");
  for (const first of ["RIGHT JOIN", "FULL OUTER JOIN", "LEFT JOIN", "JOIN"]) {
    expect(verdict(chain(first, "LEFT OUTER JOIN")).kind).toBe("select");
    expect(verdict(chain(first, "JOIN")).kind).toBe("select");
  }
});

test("a CROSS JOIN is refused, whose rows Harper can leave out", () => {
  const cross = "SELECT x.a FROM t AS x CROSS JOIN u AS y";
  expect(refusal(`${cross} WHERE x.a = 1`)).toContain("a comma for the CROSS JOIN");
  expect(refusal(cross)).toContain("a condition on the key of each table");
  expect(refusal(`${cross} ORDER BY x.a`)).toContain("a comma for the CROSS JOIN");
  expect(verdict("SELECT cross.a FROM `cross`").kind).toBe("select");
  expect(verdict("SELECT x.a FROM t AS x, u AS y WHERE x.a = 1 AND y.a > 0").kind).toBe("select");
});

test("a JOIN without an ON is refused, which is a CROSS JOIN too", () => {
  for (const text of [
    "SELECT x.a FROM t AS x JOIN u AS y WHERE y.a = 1",
    "SELECT x.a FROM t AS x INNER JOIN u AS y",
    "SELECT x.a FROM t AS x LEFT JOIN s.u y ORDER BY x.a",
    "SELECT x.a FROM t AS x JOIN u AS y ON x.a = y.a JOIN v AS z WHERE z.a = y.a",
    "SELECT x.a FROM t AS x JOIN v AS z JOIN u AS y ON x.a = y.a",
    "SELECT x.a FROM t AS x JOIN u AS y, v AS z WHERE z.a = y.a",
    "SELECT COUNT(*) AS n FROM t AS x JOIN u AS y LIMIT 3",
  ]) {
    expect(refusal(text)).toContain("a JOIN without an ON");
  }
  for (const text of [
    "SELECT x.a FROM t AS x JOIN s.u AS y USING (a) JOIN v AS z ON z.a = y.a",
    "SELECT x.a FROM t AS x NATURAL JOIN u AS y",
    "SELECT x.a FROM t AS x NATURAL FULL OUTER JOIN u AS y",
    "SELECT x.a FROM t AS x NATURAL LEFT OUTER JOIN u AS y WHERE x.a = 1",
  ]) {
    expect(verdict(text).kind).toBe("select");
  }
});

test("the same part twice in a GROUP BY is refused", () => {
  for (const group of ["COALESCE(a, 'x'), COALESCE(a, 'x')", "a, b, a", "UPPER(a), upper(t.a)"]) {
    expect(refusal(`SELECT COUNT(*) AS n FROM t GROUP BY ${group}`)).toContain("the same part twice");
  }
  expect(verdict("SELECT COUNT(*) AS n FROM t JOIN u ON t.c = u.c GROUP BY t.a, u.a").kind).toBe("select");
});

describe("what was not compared with another database", () => {
  const uncompared = (text: string) => verdict(text).uncompared;

  test("is named, each once and in the order of the text", () => {
    expect(uncompared("SELECT mode(a), MAD(b), MODE(c) FROM t WHERE a REGEXP 'x'")).toEqual(["MODE", "MAD", "REGEXP"]);
    expect(uncompared("SELECT a || b FROM t WHERE a !== 1 AND b > ANY (1, 2) AND c < ALL (1, 2)")).toEqual([
      "||",
      "!==",
      "ANY",
      "ALL",
    ]);
    expect(uncompared("SELECT CURRENT_DATE, NOW() FROM t WHERE a = 1 ORDER BY a DESC NULLS LAST")).toEqual([
      "CURRENT_DATE",
      "NOW",
      "NULLS LAST",
    ]);
    const four = "SELECT a.x FROM a JOIN b ON a.i = b.i JOIN c ON b.i = c.i, d";
    expect(uncompared(four)).toEqual(["a join of four tables or more"]);
    expect(uncompared("SELECT on FROM a ORDER BY a.on")).toBeUndefined();
    expect(uncompared("SELECT a.x FROM a FULL OUTER JOIN b ON a.i = b.i")).toEqual(["FULL OUTER JOIN"]);
    expect(uncompared("SELECT a.x FROM a OUTER JOIN b ON a.i = b.i")).toEqual(["OUTER JOIN"]);
    expect(uncompared("SELECT a.x FROM a LEFT OUTER JOIN b ON a.i = b.i")).toBeUndefined();
    expect(uncompared("SELECT a.x FROM a JOIN b USING (i) WHERE a.y ILIKE 'x'")).toEqual(["USING", "ILIKE"]);
    expect(uncompared("SELECT a FROM t WHERE b == 1 AND c === 2")).toEqual(["==", "==="]);
  });

  test("is named of a call too", () => {
    const PLACE = "SUBSTRING from a place that is no number from 1 on";
    expect(uncompared("SELECT TRIM(a, 'x'), MIN(a, b), COUNT(a, UPPER(b)), ROUND(a, 1, 2) FROM t")).toEqual([
      "TRIM with 2 arguments",
      "MIN with 2 arguments",
      "COUNT with 2 arguments",
      "ROUND with 3 arguments",
    ]);
    expect(uncompared("SELECT SUBSTRING(a, -2, 1), SUBSTRING(a, - 3) FROM t")).toEqual([PLACE]);
    for (const place of ["(-2)", "0", "0.5", "1.5", "0 - 2", "LENGTH(a) - 5", "b", "2 - b"]) {
      expect(uncompared(`SELECT SUBSTRING(a, ${place}, 1) FROM t`)).toEqual([PLACE]);
    }
    expect(uncompared("SELECT CAST(a AS DATE), CONVERT(float, b) FROM t")).toEqual([
      "CAST to DATE",
      "CONVERT to FLOAT",
    ]);
    expect(uncompared("SELECT CAST(a AS `date`) FROM t")).toEqual(["CAST to DATE"]);
    expect(uncompared("SELECT a FROM t WHERE a IN b ORDER BY a COLLATE NOCASE")).toEqual([
      "IN without brackets",
      "COLLATE",
    ]);
  });

  test("is not said of what was", () => {
    for (const text of [
      "SELECT UPPER(a), COUNT(DISTINCT b), ROUND(AVG(c), 1), YEAR(d) FROM t GROUP BY UPPER(a)",
      "SELECT ALL a FROM t WHERE a LIKE 'x' AND b <> 1 AND c != 2",
      "SELECT `any`, t.`regexp`, `now` FROM t",
      "SELECT a.x FROM a JOIN b ON a.i = b.i JOIN c ON b.i = c.i",
      "SELECT CAST(a + 1 AS INT), cast(ABS(a) AS VARCHAR(5)), CONVERT(INT, a), SUBSTRING(a, 1, b - 1) FROM t",
      "SELECT CONCAT(a, b, c, d), COALESCE(a, b, c), IF(a = 1, 2, 3), REPLACE(a, 'x', 'y'), (a), a - 1 FROM t",
    ]) {
      expect(uncompared(text)).toBeUndefined();
    }
  });
});
