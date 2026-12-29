/**
 * Which texts the server may read in another way than the editor, those with a quote or `--` in a block comment, and
 * which hold more than one statement.
 */
import { expect, test } from "bun:test";
import { holdsAnother, readsDifferently } from "../../src/comments";

test.each([
  "/* it's */ select 1",
  '/* a " b */ select 1',
  "/* a ` b */ select 1",
  "/* a -- b */ select 1",
  "select 1 /* a /* b */ it's */",
  "select a[1 /* it's */] from t",
  "select 'a' /* it's",
  "select $$a$$",
  "select 'a', $$b",
  "select a$$b",
  "-- one\nselect $$",
  "-- one\n/* it's */ select 1",
  "-- one\r/* it's */ select 1",
])("told: %j", (text) => {
  expect(readsDifferently(text)).toBe(true);
});

test.each([
  "select 1",
  "/* plain - words */ select 1 /* and /* nested */ ones */",
  "-- it's a line\nselect 1",
  "select '/* it''s no comment */', \"/* nor -- this */\"",
  "select a[1], b['x'] from t",
  "select $1, a$b",
  "insert into t values ('costs $$5', '$$', \"a$$b\")",
  "select 1 -- $$ in a line\n/* and $$ in a comment */",
  "",
])("not told: %j", (text) => {
  expect(readsDifferently(text)).toBe(false);
});

test.each([
  "select 1; select 2",
  "select 1;select 2;",
  "; select 1",
  "select 1; /* one */ -- two\n select 2",
  "select a[1; 2] from t",
  "select 'a;b'; x",
  "select 1;\u00a0",
  // A text that is both is refused for its second statement, before the server is asked what it is.
  "/* it's */ select 1; select 2",
  "select $$a$$; select 2",
])("holds another statement: %j", (text) => {
  expect(holdsAnother(text)).toBe(true);
});

test.each([
  "",
  "select 1",
  "select 1;",
  "select 1 ; \r\n\t",
  "select 1;;",
  "select 1; -- it's; the end",
  "select 1; /* one; /* two; */ */ -- three",
  "select ';', \"a;b\", `c;d` from t -- ; e",
  "insert into t values ('it''s; one')",
  "select a[1], b[';'] from t",
  // What stands behind this opening is a text to the editor. Such a text runs only as a read, whatever it holds.
  "select $$a; select 2",
])("holds one statement at most: %j", (text) => {
  expect(holdsAnother(text)).toBe(false);
});

test("a long text of openings and one of quotes are read in the time of their length", () => {
  const started = performance.now();
  expect(readsDifferently("/*".repeat(500_000))).toBe(false);
  expect(readsDifferently("'".repeat(1_000_000))).toBe(false);
  expect(readsDifferently("[".repeat(1_000_000))).toBe(false);
  expect(holdsAnother(`;${"/*".repeat(500_000)}`)).toBe(false);
  expect(holdsAnother(`${";".repeat(500_000)}${" ".repeat(500_000)}`)).toBe(false);
  expect(performance.now() - started).toBeLessThan(2_000);
});
