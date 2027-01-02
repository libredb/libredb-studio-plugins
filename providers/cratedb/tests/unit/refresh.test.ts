/** The refresh behind an edit of a cell: which texts are one of the grid's, and how the table is named then. */
import { describe, expect, test } from "bun:test";
import { refreshBehind } from "../../src/refresh";

/** As Studio's grid writes an edit, with the table as the query of the user names it. */
const edit = (table: string, set = `"v" = 'a'`, where = `"id" = 1`): string =>
  `UPDATE ${table} SET ${set} WHERE ${where}`;

describe("the edit of a cell", () => {
  test.each(["t", "doc.t", "crate.doc.t", "T_1", '"My Table"', '"My".t', 'doc."a""b.c"', '"select"."from"'])(
    "of %s is followed by a refresh of the table in the same words",
    (table) => {
      expect(refreshBehind(edit(table))).toBe(`REFRESH TABLE ${table}`);
    },
  );

  test.each([
    [`"v" = NULL`, `"id" = '9007199254740993'`],
    [`"v" = 'it''s', "a""b" = ' WHERE "x" = 1'`, `"my_id" = 'it''s'`],
    [`"v" = ''`, `"id" = -1.5`],
    [`"d['x']" = 'a\n\\'`, `"id" = 1e+21`],
  ])("that sets %s where %s is one", (set, where) => {
    expect(refreshBehind(edit("doc.t", set, where))).toBe("REFRESH TABLE doc.t");
  });
});

describe("no refresh is written behind", () => {
  test.each([
    edit("t a"),
    edit("t AS a"),
    edit("doc . t"),
    edit("/* a */ t"),
    edit("t -- a\n"),
    edit("a.b.c.d"),
    edit("pg_catalog.pg_class; drop table t"),
    edit("t", `"v" = 1`),
    edit("t", `"v" = 'a' || 'b'`),
    edit("t", `v = 'a'`),
    edit("t", `"v" = 'a'`, `"id" = 1 OR true`),
    edit("t", `"v" = 'a'`, `"id" = (SELECT 1)`),
    edit("t", `"v" = 'a'`, `"id" = NULL`),
    `${edit("t")};`,
    `${edit("t")} RETURNING id`,
    `${edit("t")}\n`,
    ` ${edit("t")}`,
    `update t set "v" = 'a' where "id" = 1`,
    `UPDATE t SET "v" = 'a'`,
    `DELETE FROM t WHERE "id" = 1`,
    "",
  ])("%j", (text) => {
    expect(refreshBehind(text)).toBeUndefined();
  });

  test("a text that only begins like one, in a time that grows with its length alone", () => {
    const long = [
      edit("t", `"v" = '${"''".repeat(500_000)}`),
      edit("t", `"v" = '${`', "v" = '`.repeat(100_000)}`),
      `UPDATE ${'""'.repeat(500_000)}`,
      `UPDATE ${"a.".repeat(500_000)}`,
    ];
    const started = performance.now();
    expect(long.map(refreshBehind)).toEqual([undefined, undefined, undefined, undefined]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("and a long one is still one", () => {
    expect(refreshBehind(edit("t", `"v" = '${"it''s ".repeat(150_000)}'`))).toBe("REFRESH TABLE t");
  });
});
