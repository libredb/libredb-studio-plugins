/**
 * Each kind of an ORDER BY beside each kind of a list, with what becomes of it without a WHERE and behind one: a change
 * of order.ts shows here. Each verdict was held against the rows of Harper 5.3.7 and 5.4.6.
 */
import { describe, expect, test } from "bun:test";
import { verdictOf } from "../../src/gate";
import { readText } from "../../src/texts";

/** What a refusal says, by the word that stands for it in the tables. */
const REFUSED = {
  lost: "can lose an order by a name given with AS or by the number",
  name: "can lose an order by an expression that holds a name",
  first: "can order by the first expression of the list",
  aggregate: "names an aggregate that the list does not have in the same words",
  column: "has the column of the ORDER BY more than once",
  values: "answers no row where the list of a SELECT holds values alone",
  taken: "is the name of a column too, and that column stands in front of it",
  table: "can read a column without its table from the wrong one",
};
/** Sent with a LIMIT, sent whole and cut here, or sent once the description of the table tells of its indexes. */
type Verdict = "sent" | "whole" | "asked" | keyof typeof REFUSED;
/** The list, the ORDER BY, and what becomes of it without a WHERE and behind one. */
type Row = readonly [list: string, order: string, alone: Verdict, behindWhere: Verdict];

const ROWS: readonly Row[] = [
  ["a", "a", "sent", "sent"],
  ["a", "t.a", "sent", "sent"],
  ["a", "(a)", "whole", "whole"],
  ["a", "a + 1", "whole", "whole"],
  ["a", "1", "sent", "lost"],
  ["a", "b", "sent", "sent"],
  ["a", "UPPER(b)", "whole", "whole"],
  ["t.a", "a", "sent", "sent"],
  ["a AS x", "a", "whole", "whole"],
  ["a AS x", "t.a", "whole", "whole"],
  ["a AS x", "x", "whole", "lost"],
  ["a AS x", "(x)", "name", "name"],
  ["a AS x", "UPPER(x)", "name", "name"],
  ["a AS x", "UPPER(a)", "whole", "whole"],
  ["a AS x", "1", "sent", "lost"],
  ["a AS x", "t.a, 1", "sent", "sent"],
  ["Town AS town", "Town", "whole", "lost"],
  ["Town AS town", "t.Town", "whole", "whole"],
  ["`b c` AS b_c", "`b c`", "whole", "whole"],
  ["`b c` AS b_c", "b_c", "whole", "lost"],
  ["UPPER(a)", "UPPER(a)", "whole", "whole"],
  ["UPPER(a)", "upper(t.a)", "whole", "whole"],
  ["UPPER(a)", "(UPPER(a))", "whole", "whole"],
  ["UPPER(a)", "UPPER(a), 1", "sent", "sent"],
  ["UPPER(a)", "CONCAT(UPPER(a), 'z')", "first", "first"],
  ["UPPER(a)", "1", "sent", "lost"],
  ["UPPER(a)", "a", "sent", "sent"],
  ["UPPER(a)", "UPPER(b)", "first", "first"],
  ["UPPER(a) AS x", "UPPER(a)", "whole", "whole"],
  ["UPPER(a) AS x", "x", "whole", "lost"],
  ["UPPER(a) AS x", "UPPER(x)", "first", "first"],
  ["UPPER(a), LENGTH(b) AS l", "LENGTH(b)", "first", "first"],
  ["UPPER(a), LENGTH(b) AS l", "LENGTH(b), 2", "first", "first"],
  ["UPPER(a), LENGTH(b) AS l", "UPPER(a), LENGTH(b), 2", "sent", "sent"],
  ["UPPER(a), LENGTH(b) AS l", "l", "whole", "lost"],
  ["UPPER(a), LENGTH(b) AS l", "2", "sent", "lost"],
  ["UPPER(a), LENGTH(b) AS l", "b", "sent", "sent"],
  ["'x' AS kind", "'x'", "values", "whole"],
  ["'x' AS kind", "kind", "values", "lost"],
  ["'x' AS kind", "a", "values", "sent"],
  ["'x' AS kind, a", "'x'", "whole", "whole"],
  ["'x' AS kind, a", "kind", "whole", "lost"],
  ["'x' AS kind, a", "a", "sent", "sent"],
  ["'x' AS kind, a", "UPPER(a)", "first", "first"],
];
/** A name given with AS that is the one of a column too, here of `a`, `b` or `c`. */
const NAMES_OF_COLUMNS: readonly Row[] = [
  ["a AS b", "b", "whole", "lost"],
  ["a AS b", "a", "whole", "whole"],
  ["a AS b, b AS c", "b", "whole", "lost"],
  ["b, a AS b", "b", "taken", "taken"],
  ["b AS c, a AS b", "b", "taken", "taken"],
  ["b AS c, a AS b", "c", "whole", "lost"],
  ["UPPER(a) AS a", "a", "whole", "lost"],
  ["UPPER(a) AS a", "UPPER(a)", "whole", "whole"],
  ["b, UPPER(a) AS b", "b", "taken", "taken"],
  ["b, UPPER(a) AS b", "UPPER(a)", "whole", "whole"],
];
/** Of t and u, whose column c may have the name of one of t. */
const JOINS: readonly Row[] = [
  ["t.a, u.c", "u.c", "sent", "sent"],
  ["t.a, u.c", "c", "sent", "sent"],
  ["t.a, u.c", "u.d", "sent", "sent"],
  ["t.a, u.c", "d", "table", "table"],
  ["t.a, u.c AS x", "u.c", "sent", "sent"],
  ["t.a, u.c AS x", "x", "sent", "lost"],
  ["t.a, u.c AS x", "2", "sent", "lost"],
  ["t.a, u.c AS b", "b", "sent", "lost"],
  ["t.b, u.c AS b", "b", "taken", "taken"],
  ["t.a, UPPER(u.c) AS x", "UPPER(u.c)", "sent", "sent"],
  ["t.a, UPPER(u.c) AS x", "UPPER(c)", "first", "first"],
  ["t.a, UPPER(u.c) AS x", "u.c", "sent", "sent"],
  ["t.a, c", "t.a", "table", "table"],
];
const JOINED_GROUPS: readonly Row[] = [
  ["u.c, COUNT(*) AS n", "u.c", "sent", "sent"],
  ["u.c, COUNT(*) AS n", "c", "sent", "sent"],
  ["u.c, COUNT(*) AS n", "n", "sent", "asked"],
  ["u.c, SUM(t.a) AS n", "SUM(t.a)", "sent", "sent"],
  ["u.c, SUM(t.a) AS a", "a", "sent", "asked"],
  ["u.c, MIN(t.a) AS low, MAX(t.a) AS a", "a", "taken", "taken"],
];
const GROUPS: readonly Row[] = [
  ["a, SUM(b) AS n", "a", "sent", "sent"],
  ["a, SUM(b) AS n", "SUM(b)", "sent", "sent"],
  ["a, SUM(b) AS n", "SUM(t.b)", "sent", "sent"],
  ["a, SUM(b) AS n", "(SUM(b))", "sent", "sent"],
  ["a, SUM(b) AS n", "n", "sent", "asked"],
  ["a, SUM(b) AS n", "(n)", "name", "name"],
  ["a, SUM(b) AS n", "1 + n", "name", "name"],
  ["a, SUM(b) AS n", "2", "sent", "asked"],
  ["a, SUM(b) AS n", "COUNT(*)", "sent", "sent"],
  ["a, SUM(b) AS n", "SUM(b) / COUNT(*)", "sent", "sent"],
  ["a, SUM(b) AS n", "UPPER(a)", "sent", "sent"],
  ["a, COUNT(a) AS n", "a", "sent", "sent"],
  ["a, COUNT(a) AS n", "t.a", "column", "column"],
  ["COUNT(a) AS n, a", "a", "column", "column"],
  ["COUNT(a) AS n, a", "n", "sent", "asked"],
  ["a, t.b, a AS x", "t.a", "column", "column"],
  ["a, COUNT(*) AS n", "COUNT(*)", "sent", "sent"],
  ["a, COUNT(*) AS n", "n", "sent", "asked"],
  ["a, COUNT(*)", "COUNT(*)", "sent", "sent"],
  ["a, COUNT(*)", "(COUNT(*))", "aggregate", "aggregate"],
  ["a, COUNT(*)", "2", "sent", "asked"],
  ["a, COUNT(*)", "SUM(b)", "aggregate", "aggregate"],
  ["a, COUNT(*)", "a", "sent", "sent"],
  ["a, COUNT(*)", "UPPER(a)", "sent", "sent"],
  ["a, COUNT(DISTINCT b) AS n", "COUNT(DISTINCT b)", "sent", "sent"],
  ["a, COUNT(DISTINCT b) AS n", "n", "sent", "asked"],
  ["a, SUM(b * c) AS m, SUM(b) AS n", "SUM(b * c)", "sent", "sent"],
  ["a, SUM(b * c) AS m, SUM(b) AS n", "SUM(b)", "sent", "sent"],
  ["a, SUM(b * c) AS m, SUM(b) AS n", "SUM(t.b)", "aggregate", "aggregate"],
  ["a, SUM(b * c) AS m, SUM(b) AS n", "(SUM(b))", "aggregate", "aggregate"],
  ["a, SUM(b * c) AS m, SUM(b) AS n", "ABS(SUM(b))", "aggregate", "aggregate"],
  ["a, SUM(b * c) AS m, SUM(b) AS n", "COUNT(*)", "aggregate", "aggregate"],
  ["a, SUM(b * c) AS m, SUM(b) AS n", "a", "sent", "sent"],
  ["a, SUM(b * c) AS m, SUM(b) AS n", "UPPER(a)", "first", "first"],
  ["a, SUM(b * c) AS m, SUM(b) AS n", "m", "sent", "asked"],
  ["a, SUM(b * c) AS m, SUM(b) AS n", "3", "sent", "asked"],
  ["a, MAX(b) - MIN(b) AS d", "MAX(b) - MIN(b)", "sent", "sent"],
  ["a, MAX(b) - MIN(b) AS d", "(MAX(b) - MIN(b))", "sent", "sent"],
  ["a, MAX(b) - MIN(b) AS d", "MAX(b)", "aggregate", "aggregate"],
  ["a, MAX(b) - MIN(b) AS d", "d", "sent", "asked"],
  ["a, UPPER(a) AS u, COUNT(*) AS n", "COUNT(*)", "sent", "sent"],
  ["a, UPPER(a) AS u, COUNT(*) AS n", "UPPER(a)", "sent", "sent"],
  ["a, UPPER(a) AS u, COUNT(*) AS n", "n", "sent", "asked"],
  ["a, UPPER(a) AS u, COUNT(*) AS n", "u", "sent", "lost"],
  ["a, UPPER(a) AS u, COUNT(*) AS n", "SUM(b)", "aggregate", "aggregate"],
];

function verdict(text: string): string {
  try {
    const { whole, grouped } = verdictOf(readText(text));
    return whole ? "whole" : grouped ? "asked" : "sent";
  } catch (error) {
    const { message } = error as Error;
    return Object.entries(REFUSED).find(([, words]) => message.includes(words))?.[0] ?? message;
  }
}

describe.each([
  ["a row", ROWS, "FROM t", ""],
  ["a row with a name of a column", NAMES_OF_COLUMNS, "FROM t", ""],
  ["a group", GROUPS, "FROM t", " GROUP BY a"],
  ["a row of a join", JOINS, "FROM t JOIN u ON t.id = u.tid", ""],
  ["a group of a join", JOINED_GROUPS, "FROM t JOIN u ON t.id = u.tid", " GROUP BY u.c"],
] as const)("the order of %s", (_of, rows, from, group) => {
  const where = from === "FROM t" ? "WHERE c = 1" : "WHERE t.c = 1";
  test.each(rows)("SELECT %s ... ORDER BY %s: %s, behind a WHERE %s", (list, order, alone, behindWhere) => {
    const [select, by] = [`SELECT ${list} ${from}`, `${group} ORDER BY ${order}`];
    expect([verdict(`${select}${by}`), verdict(`${select} ${where}${by}`)]).toEqual([alone, behindWhere]);
  });
});
