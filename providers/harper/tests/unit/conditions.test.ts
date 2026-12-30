/** Conditions of a SELECT that Harper answers with other rows, and the spellings that it reads as they are. */
import { describe, expect, test } from "bun:test";
import { verdictOf } from "../../src/gate";
import { readText } from "../../src/texts";
import { growthOf, QUADRATIC } from "../helpers/growth";
import { refusedIn } from "../helpers/refused";

const sent = (text: string, isBefore54 = false) => verdictOf(readText(text), isBefore54).kind;
const refusal = (text: string, isBefore54 = false): string => refusedIn(() => verdictOf(readText(text), isBefore54));
const SPELLED = "as the value it looks like";
const QUOTE = "a quote inside it";
const select = (condition: string) => `SELECT a FROM t WHERE ${condition}`;

describe("a text that looks like another value", () => {
  test.each([
    "code <> '5'",
    "code != '5' AND a = 1",
    "code !== '5'",
    'code <> "5"',
    "code <> ('5')",
    "'5' <> code",
    "code > '4'",
    "code <= '-5.0'",
    "code NOT IN ('bob', '5')",
    "code NOT IN ('bob', ('5'))",
    "NOT (code IN ('bob', '5'))",
    "code <> ALL ('5', 'bob')",
    "NOT code = '5'",
    "NOT (a = 1 AND (b = 2 OR code = '5'))",
    "NOT ('5' = code)",
    "code <> ' 5'",
    "code <> '0.50'",
    "code <> '0'",
    "code <> '9223372036854775807'",
    "code <> 'true'",
    "NOT (code = 'NULL')",
    "code NOT LIKE 'true'",
    "code NOT LIKE ('true')",
    "NOT (code LIKE 'true')",
    "at <> '2026-01-01T00:00:00Z'",
    "at > '2026-01-01T00:00:00.000+02:00'",
  ])("is compared as that in %s, which is refused", (condition) => {
    expect(refusal(select(condition))).toContain(SPELLED);
  });

  test.each([
    "code = '5'",
    "'5' = code",
    "code = 'true'",
    "code IN ('bob', '5')",
    "code = ANY ('5', '6')",
    "code NOT LIKE '5'",
    "code NOT BETWEEN '5' AND '5'",
    "NOT (a = 1) AND code = '5'",
    "NOT a = 1 OR code = '5'",
    "NOT (a = 1 OR b = 2) AND (code = '5' OR code = '6')",
    "NOT (code LIKE '5')",
    "a NOT IN (1, 2) AND code = '5'",
    "code <> 'bob'",
    "code <> '05'",
    "code <> '1e3'",
    "code <> ''",
    "at <> '2026-01-01'",
    "CONCAT(code, '5') <> 'bob5'",
    "NOT (REPLACE(code, '5', 'x') = 'bob')",
  ])("is a text in %s, which is sent", (condition) => {
    expect(sent(select(condition))).toBe("select");
  });

  test("is inserted as it is", () => {
    expect(sent("INSERT INTO t (code, b) VALUES ('5', 'null')")).toBe("insert");
  });

  test("is named in the refusal, with what to write, and no more than a piece of it", () => {
    expect(refusal("SELECT a FROM t WHERE code <> '5'")).toContain("write = '5' without a NOT, or NOT LIKE '5'.");
    expect(refusal("SELECT a FROM t WHERE code <> 'true'")).not.toContain("NOT LIKE");
    expect(refusal(`SELECT a FROM t WHERE code <> '${"5".repeat(300)}'`).length).toBeLessThan(500);
  });
});

test.each(["1 < price", "3 >= price AND a = 1", "'c' > name", "(3 > price)", "NOT 3 > price"])(
  "%s has its value before the column, which is refused",
  (condition) => {
    expect(refusal(select(condition))).toContain("Write the column first");
  },
);

test.each(["price > 1", "price + 1 < 5", "price - 1 < b", "3 = price", "1 + 2 > price", "-1 < price"])(
  "%s is sent",
  (condition) => {
    expect(sent(select(condition))).toBe("select");
  },
);

test.each(["NOT a IN (1, 2)", "b = 1 AND NOT t.`a b` IN ('x', 'y')"])(
  "%s is refused, with what to write",
  (condition) => {
    expect(refusal(select(condition))).toContain("Write column NOT IN (values)");
  },
);

test.each(["NOT a BETWEEN 1 AND 2", "b = 1 AND NOT t.`a b` BETWEEN 'x' AND 'y'"])(
  "%s is refused, with what to write",
  (condition) => {
    for (const isBefore54 of [true, false]) {
      expect(refusal(select(condition), isBefore54)).toContain("Write column NOT BETWEEN a AND b");
    }
    expect(sent(select("a NOT BETWEEN 1 AND 2"))).toBe("select");
  },
);

test.each([
  ["NOT ABS(a) IN (1, 2)", "NOT IN (values)"],
  ["NOT a + 1 IN (1, 2)", "NOT IN (values)"],
  ["NOT (a) IN (1, 2)", "NOT IN (values)"],
  ["NOT a NOT IN (1, 2)", "where two NOTs stand"],
  ["b = 1 OR NOT NOT a IN (1, 2)", "where two NOTs stand"],
  ["NOT (a) BETWEEN 1 AND 2", "NOT BETWEEN a AND b"],
  ["NOT a + 1 BETWEEN 1 AND 2", "NOT BETWEEN a AND b"],
  ["NOT a NOT BETWEEN 1 AND 2", "where two NOTs stand"],
  ["(b = 1 AND NOT CONCAT(a, 'x') BETWEEN 'a' AND 'b')", "NOT BETWEEN a AND b"],
])("%s is refused, whatever stands between the two words", (condition, spelling) => {
  expect(refusal(select(condition))).toContain(spelling);
  expect(refusal(select(condition), true)).toContain(spelling);
});

test("a NOT reaches no further than its own condition", () => {
  for (const condition of [
    "NOT ABS(a) = 1 AND b IN (1, 2)",
    "NOT a LIKE 'x' OR b BETWEEN 1 AND 2",
    "(NOT a LIKE 'x') AND b IN (1, 2)",
    "a NOT LIKE 'x' AND b NOT IN (1, 2)",
    "NOT COALESCE(a IN (1, 2), FALSE)",
    "IF(NOT COALESCE(a, FALSE), b, c) IN (1, 2)",
  ]) {
    expect(sent(select(condition))).toBe("select");
    expect(sent(select(condition), true)).toBe("select");
  }
  expect(sent("SELECT a FROM t WHERE NOT a LIKE 'x' ORDER BY b IN (1, 2)")).toBe("select");
});

test("a NOT in front of an IF or a CASE is refused before 5.4", () => {
  for (const condition of ["NOT IF(a = 1, TRUE, FALSE)", "b = 2 AND NOT iif(a = 1, TRUE, FALSE)"]) {
    expect(sent(select(condition))).toBe("select");
    expect(refusal(select(condition), true)).toContain("the opposite of what it holds");
  }
  expect(refusal("SELECT NOT CASE WHEN a THEN TRUE END FROM t", true)).toContain("the opposite of what it holds");
  expect(sent(select("NOT COALESCE(a, FALSE)"), true)).toBe("select");
});

test("a CASE inside a condition is refused, and sent where the columns stand", () => {
  for (const text of [
    select("CASE WHEN a = 1 THEN FALSE ELSE TRUE END"),
    select("b = 2 AND COALESCE(case a WHEN 1 THEN 2 END, 0) = 0"),
    "SELECT a FROM t GROUP BY a HAVING CASE WHEN COUNT(*) > 1 THEN 1 END = 1",
    "SELECT a FROM t JOIN u ON CASE WHEN a = 1 THEN 1 END = b",
  ]) {
    expect(refusal(text)).toContain("Write the condition with AND and OR");
    expect(refusal(text, true)).toContain("Write the condition with AND and OR");
  }
  for (const text of [
    "SELECT CASE WHEN a = 1 THEN 2 END AS x, t.where FROM t WHERE b = 1",
    "SELECT t.where, CASE WHEN a = 1 THEN 2 END AS x FROM t",
    "SELECT a FROM t WHERE b = 1 GROUP BY CASE WHEN a = 1 THEN 2 END",
    "SELECT a FROM t WHERE b = 1 ORDER BY CASE WHEN a = 1 THEN 2 END",
    select("t.case = 1"),
  ]) {
    expect(sent(text)).toBe("select");
    expect(sent(text, true)).toBe("select");
  }
});

test("the ELSE of a CASE is refused, since Harper leaves it out", () => {
  for (const text of [
    "SELECT CASE WHEN a = 1 THEN 2 ELSE 3 END AS x FROM t",
    "SELECT AVG(CASE a WHEN 1 THEN 1 else 0 END) AS x FROM t WHERE b = 1",
  ]) {
    expect(refusal(text)).toContain("Write IF(condition, value, other value)");
    expect(refusal(text, true)).toContain("Write IF(condition, value, other value)");
  }
  expect(sent("SELECT t.else, IF(a = 1, 2, 3) AS x FROM t", true)).toBe("select");
});

test("a comparison inside an IF or an IIF of a condition is refused before 5.4", () => {
  for (const condition of [
    "IF(a = 1, FALSE, TRUE)",
    "b = 2 AND iif(UPPER(a) <> 'X', 1, 2) = 2",
    "IF(a IN (1, 2), 1, 2) = 2",
    "IF(a LIKE 'x', 1, 2) = 2",
    "IF(a BETWEEN 1 AND 2, 1, 2) = 2",
    "IF(b, (a > 1), TRUE)",
  ]) {
    expect(sent(select(condition))).toBe("select");
    expect(refusal(select(condition), true)).toContain("inside an IF");
  }
  for (const text of [
    select("IF(a, b, c) = 1 AND (d = 2)"),
    select("COALESCE(a = 1, FALSE) = FALSE"),
    "SELECT IF(a = 1, 2, 3) AS x FROM t WHERE b = 1",
    "SELECT a FROM t WHERE b = 1 GROUP BY IF(a = 1, 2, 3)",
  ]) {
    expect(sent(text, true)).toBe("select");
  }
});

test("a NOT in front of a comparison is refused before 5.4", () => {
  for (const condition of ["NOT a = 1", "NOT t.a > 1", "b = 2 AND NOT a <> 1", "NOT `a b` <= 1"]) {
    expect(sent(select(condition))).toBe("select");
    expect(refusal(select(condition), true)).toContain("Write the opposite, such as column <> value");
  }
  for (const condition of ["a <> 1", "NOT a LIKE 'x'", "NOT a IS NULL", "NOT REGEXP_LIKE(a, 'x')"]) {
    expect(sent(select(condition), true)).toBe("select");
  }
});

test("a NOT in front of a bracket is refused before 5.4", () => {
  for (const condition of ["NOT (a = 1)", "b = 2 OR NOT (a = 1 AND c = 3)"]) {
    expect(sent(select(condition))).toBe("select");
    expect(refusal(select(condition), true)).toContain("the opposite of what it holds");
    expect(refusal(select(condition), true)).not.toContain("NOT column");
  }
  for (const condition of ["a <> 1", "a NOT IN (1, 2)", "a IS NOT NULL", "a NOT LIKE 'x'"]) {
    expect(sent(select(condition), true)).toBe("select");
  }
});

test("IS NOT NULL is sent", () => {
  expect(sent(select("b IS NOT NULL AND NOT (c IS NULL)"))).toBe("select");
});

describe("a quote inside a text, for a server older than 5.4", () => {
  test.each([
    select("name = 'O''Brien'"),
    select(`UPPER(name) = "O'BRIEN"`),
    "SELECT 'it''s'",
    "INSERT INTO t (a) VALUES (CONCAT('it''s', 'b'))",
    "INSERT INTO t (a, b) VALUES (1, ('it''s'))",
    "INSERT INTO t (a) VALUES ('it''s' || 'b')",
  ])("is refused in %s", (text) => {
    expect(refusal(text, true)).toContain(QUOTE);
    expect(sent(text)).toBeDefined();
  });

  test.each([
    "INSERT INTO t (a, b) VALUES ('it''s', 1), (2, \"it's\")",
    "SELECT a FROM t WHERE name = 'O\"Brien' AND b = 'c'",
  ])("is sent in %s", (text) => {
    expect(sent(text, true)).toBeDefined();
  });
});

test("a number that JavaScript writes with an exponent is sent to 5.4 and newer alone", () => {
  const statements = (number: string) => [
    select(`price > ${number}`),
    `SELECT a, ${number} AS b FROM t`,
    `UPDATE shop.dog SET price = ${number} WHERE id = 1`,
    `UPDATE shop.dog SET price = ${number}`,
    `DELETE FROM shop.dog WHERE price = ${number}`,
    `INSERT INTO t (a) VALUES (${number})`,
  ];
  for (const number of ["0.0000001", "-0.00000025", "1.0e-7", "1.0e21", "-1000000000000000000000"]) {
    for (const text of statements(number)) {
      expect(refusal(text, true)).toContain("to Harper 5.4 and newer alone");
      expect(sent(text)).toBeDefined();
    }
  }
  for (const number of ["0.000001", "-0.5", "1.0e3", "1.5e-6", "100000000000000000000", "0"]) {
    for (const text of statements(number)) expect(sent(text, true)).toBeDefined();
  }
});

test("a date with a time zone is refused with its milliseconds", () => {
  const said = refusal(select("born > '2023-01-01T00:00:00.000Z'"));
  expect(said).toContain("write 1672531200000 for an attribute of the type Date");
  // Without its zone a text comes before the one that has it, so it is no bound of > and <=.
  expect(said).toContain("For a text write < or >= and leave the time zone out.");
  expect(sent(select("born > 1672531200000"))).toBe("select");
  expect(sent(select("born > '2023-01-01T00:00:00.000'"))).toBe("select");
});

test.each([
  ["NOT", (size: number) => `${"NOT ".repeat(size)}a = 1`],
  ["NOT and brackets", (size: number) => `${"NOT (".repeat(size)}a = 1${")".repeat(size)}`],
])("a condition of any length is read once: %s", (_, conditionOf) => {
  const growth = growthOf((size) => {
    expect(sent(select(conditionOf(size)))).toBe("select");
    expect(refusal(select(conditionOf(size)), true)).toContain("Harper before 5.4 reads a NOT");
  }, 6_000);
  expect(growth).toBeLessThan(QUADRATIC);
});

test("a call inside of calls of any depth is read once", () => {
  const growth = growthOf((size) => {
    expect(sent(select(`${"IF(".repeat(size)}a${", 1, 2)".repeat(size)}`), true)).toBe("select");
  }, 3_000);
  expect(growth).toBeLessThan(QUADRATIC);
});

describe("a comparison of a comparison", () => {
  test.each([
    "id > 9 IS TRUE",
    "n = 2 IS NOT NULL",
    "id > 3 <> true",
    "3 = n = false",
    "(id > 3) = (n = 2)",
    "true = (n = 2)",
    "((n = 2)) IS FALSE",
    "n BETWEEN 2 AND 4 IS NULL",
    "id IN (1, 2) = true",
    "s LIKE 'k%' = false",
    "s NOT LIKE 'k%' = false",
    "IF(n > 2 = true, 1, 0) = 1",
  ])("is refused: %s", (condition) => {
    for (const isBefore54 of [true, false]) {
      expect(refusal(select(condition), isBefore54)).toContain("Compare columns and values alone");
    }
    expect(refusal(`SELECT ${condition} AS x FROM dev.dog`)).toContain("Compare columns and values alone");
  });

  test.each([
    "(n = 2) AND (id > 3)",
    "(n = 2 OR id > 3) AND n <> 1",
    "n BETWEEN 2 AND 4 AND id = 3",
    "n NOT BETWEEN 2 AND 4 OR id = 3",
    "(n + 1) * 2 > (id)",
    "IF(n > 2, 1, 0) = 1",
    "n == 2",
    "n + 1 IS NULL",
    "UPPER(s) IS NOT NULL",
  ])("is none and is sent: %s", (condition) => {
    expect(sent(select(condition))).toBe("select");
  });

  test("is none across the parts of a statement", () => {
    const text =
      "SELECT a.n = 1, a.n = 2 FROM t AS a JOIN u AS b ON a.id = b.id WHERE a.n = 2 GROUP BY a.n = 1, a.n = 2";
    expect(sent(text)).toBe("select");
    expect(sent("SELECT n, COUNT(*) FROM t WHERE n = 2 GROUP BY n HAVING COUNT(*) = 2")).toBe("select");
  });
});

test("an IS of anything but null, true and false is refused", () => {
  for (const condition of ["b IS NOT TRUE", "b IS NOT FALSE", "n IS NOT 2", "n IS 2", "s IS 'k1'"]) {
    expect(refusal(select(condition))).toContain("Write column = false OR column IS NULL for column IS NOT TRUE");
  }
  for (const condition of ["b IS TRUE", "b IS FALSE", "b IS NULL", "b IS NOT NULL"]) {
    expect(sent(select(condition))).toBe("select");
  }
});

test("a NULL in the values of an IN is refused", () => {
  for (const condition of ["n IN (1, NULL)", "n IN (null)", "n NOT IN (NULL, 1)"]) {
    expect(refusal(select(condition))).toContain("Write column IN (values) OR column IS NULL");
  }
  expect(sent(select("n IN (IF(n > 2, 1, NULL), 3)"))).toBe("select");
});
