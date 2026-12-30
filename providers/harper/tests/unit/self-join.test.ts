/** A table joined with itself on a server older than 5.4: what is refused, and what is sent. */
import { describe, expect, test } from "bun:test";
import { verdictOf } from "../../src/gate";
import { readText } from "../../src/texts";

const JOIN = "FROM s.t AS a JOIN s.t AS b ON a.boss = b.id";
const kind = (text: string, isBefore54: boolean) => verdictOf(readText(text), isBefore54).kind;

describe("a WHERE that compares a column which the ON names of the other side", () => {
  const TEXTS = [
    `SELECT a.n ${JOIN} WHERE a.id > 9`,
    `SELECT a.n ${JOIN} WHERE b.n = 1 AND (a.id = 6 OR b.n = 2)`,
    `SELECT a.n ${JOIN} WHERE a.id IN (3, 6)`,
    `SELECT a.n ${JOIN} WHERE b.n = 1 AND b.\`boss\` <= 9 ORDER BY a.n`,
    `SELECT a.n ${JOIN} WHERE b.n = a.id`,
    "SELECT a.n FROM t a LEFT JOIN t b ON a.id = b.boss WHERE b.id >= 3",
    "SELECT a.n FROM t AS a JOIN data.t AS b ON a.boss = b.id WHERE a.id > 9",
    "SELECT a.n FROM t LEFT JOIN t AS a ON t.id = a.boss WHERE a.id < 3 GROUP BY a.n",
    "SELECT a.n FROM t AS a JOIN u AS c ON a.n = c.n JOIN t AS b ON a.boss = b.id WHERE a.id = 6",
    "SELECT a.n FROM t AS a JOIN t AS b ON a.boss = b.boss AND a.n > 1 WHERE b.n = 6",
  ];

  test.each(TEXTS)("is refused: %s", (text) => {
    expect(() => kind(text, true)).toThrow(
      "Write WHERE a.id + 0 > 9 for a number and CONCAT(a.name, '') = 'x' for a text",
    );
  });

  test.each(TEXTS)("is sent to 5.4 and newer: %s", (text) => {
    expect(kind(text, false)).toBe("select");
  });
});

describe("an ORDER BY of a column that the WHERE compares, named of both sides", () => {
  const TEXTS = [
    `SELECT a.n, b.id ${JOIN} WHERE b.n < 4 ORDER BY a.n`,
    `SELECT b.n, a.id ${JOIN} WHERE a.n = 3 ORDER BY b.n DESC`,
    `SELECT a.n ${JOIN} WHERE b.n IN (1, 2) ORDER BY b.n`,
    `SELECT a.n, COUNT(*) AS k ${JOIN} WHERE b.n = 'x' GROUP BY a.n ORDER BY a.n`,
    // A * names every column of its side, and one alone those of both.
    `SELECT a.*, b.id AS k ${JOIN} WHERE b.n < 4 ORDER BY b.n`,
    `SELECT * ${JOIN} WHERE b.n < 4 ORDER BY b.n`,
    `SELECT b.id AS k, * ${JOIN} WHERE b.n < 4 ORDER BY b.n`,
  ];

  test.each(TEXTS)("is refused: %s", (text) => {
    expect(() => kind(text, true)).toThrow("Write WHERE b.age + 0 > 9 for a number");
  });

  test.each(TEXTS)("is sent to 5.4 and newer: %s", (text) => {
    expect(kind(text, false)).toBe("select");
  });
});

test.each([
  `SELECT a.n, b.id ${JOIN} WHERE b.n + 0 < 4 ORDER BY a.n`,
  `SELECT a.n, b.n ${JOIN} WHERE a.n < 4 ORDER BY a.n`,
  `SELECT a.n, b.id ${JOIN} WHERE b.n < 4 ORDER BY a.k`,
  `SELECT b.id ${JOIN} WHERE b.n < 4 ORDER BY b.n`,
  `SELECT a.n ${JOIN} WHERE b.n < 4`,
  `SELECT b.*, a.id AS k ${JOIN} WHERE b.n < 4 ORDER BY b.n`,
  `SELECT b.id, COUNT(*) AS k ${JOIN} WHERE b.n < 4 GROUP BY b.id, b.n ORDER BY b.n`,
  `SELECT a.*, b.id AS k ${JOIN} WHERE b.n < 4 ORDER BY b.k`,
  `SELECT a.n ${JOIN} WHERE b.n <> 4 ORDER BY a.n`,
  "SELECT a.n FROM t AS a JOIN u AS b ON a.boss = b.id WHERE b.n = 1 ORDER BY a.n",
  `SELECT a.n ${JOIN} WHERE a.id + 0 > 9 AND CONCAT(b.boss, '') = 'x' AND ABS(a.id) = 6`,
  `SELECT a.n ${JOIN} WHERE b.id > 9 AND a.boss = 3 AND a.n = 1`,
  `SELECT a.n ${JOIN} WHERE a.id <> 9 AND a.id BETWEEN 3 AND 9 AND a.id NOT IN (4, 5) AND a.id IS NOT NULL AND a.id LIKE '1%'`,
  `SELECT a.n, COUNT(*) AS n ${JOIN} GROUP BY a.n HAVING MAX(a.id) > 9`,
  `SELECT a.id ${JOIN} ORDER BY a.id`,
  "SELECT a.n FROM t AS a JOIN u AS b ON a.boss = b.id WHERE a.id > 9",
  "SELECT a.n FROM s.t AS a JOIN r.t AS b ON a.boss = b.id WHERE a.id > 9",
  "SELECT a.n FROM t AS a JOIN t AS b ON a.boss = b.id JOIN u AS c ON a.n = c.n WHERE c.id = 1 AND c.n = 2",
  "SELECT n FROM t WHERE id > 9",
  `SELECT a.n ${JOIN} WHERE b.n = a.id + 1`,
  `SELECT a.n ${JOIN} AND b.boss > 3`,
])("before 5.4 is sent: %s", (text) => {
  expect(kind(text, true)).toBe("select");
});
