/** What the first words say: a block, a setting that is over with its statement, a write that answers counts. */
import { expect, test } from "bun:test";
import { withoutTerminator } from "../../src/reading";
import { shapeOf } from "../../src/statement-shape";

const isBlock = (text: string) => shapeOf(text).isBlock;
const isForSession = (text: string) => shapeOf(text).isForSession;

test("a block", () => {
  for (const text of [
    "BEGIN SELECT 1",
    "/* a */ begin\n",
    "a: BEGIN SELECT 1",
    "`a`: BEGIN",
    "CREATE PROCEDURE p() LANGUAGE SQL AS BEGIN SELECT 1",
    "create or replace procedure a.b.p(x INT) language sql as begin select 1",
  ]) {
    expect([text, isBlock(text)]).toEqual([text, true]);
  }
  for (const text of [
    "SELECT 'BEGIN'",
    "SELECT begin FROM t",
    "CREATE PROCEDURE p() AS SELECT 'BEGIN' -- BEGIN",
    "CREATE TABLE begin (a INT)",
    "CREATE VIEW v AS SELECT begin FROM t",
    "",
  ]) {
    expect([text, isBlock(text)]).toEqual([text, false]);
  }
});

test("a statement for its session alone", () => {
  for (const text of [
    "USE a.b",
    "set x = 1",
    "RESET",
    "DECLARE x INT",
    "CREATE TEMP VIEW v AS SELECT 1",
    "CREATE OR REPLACE TEMPORARY VIEW v AS SELECT 1",
  ]) {
    expect([text, isForSession(text)]).toEqual([text, true]);
  }
  for (const text of [
    "SELECT 1",
    "CREATE VIEW temp AS SELECT 1",
    "CREATE OR REPLACE VIEW v AS SELECT 1",
    "UPDATE t SET a = 1",
  ]) {
    expect([text, isForSession(text)]).toEqual([text, false]);
  }
});

test("a write that says how many rows it changed", () => {
  for (const word of ["INSERT", "UPDATE", "DELETE", "MERGE", "COPY"])
    expect(shapeOf(`${word} x`).changesRows).toBe(true);
  for (const word of ["SELECT", "WITH", "CREATE"]) expect(shapeOf(`${word} x`).changesRows).toBe(false);
});

test("the ; that ends a statement is taken off, and no other", () => {
  for (const [text, left] of [
    ["SELECT 1;", "SELECT 1"],
    ["SELECT 1 ; ", "SELECT 1"],
    ["SELECT 1; -- a;", "SELECT 1 -- a;"],
    ["SELECT 1 -- a;", "SELECT 1 -- a;"],
    ["SELECT ';'", "SELECT ';'"],
    ["SELECT 'a\\';'", "SELECT 'a\\';'"],
    ["SELECT r'\\';", "SELECT r'\\'"],
    ["SELECT 1 /* a /* ; */ ; */", "SELECT 1 /* a /* ; */ ; */"],
    ["SELECT 1; SELECT 2", "SELECT 1; SELECT 2"],
    ["SELECT 1;;", "SELECT 1;"],
    ["SELECT 'a;", "SELECT 'a;"],
    ["SELECT 1", "SELECT 1"],
  ] as const) {
    expect(withoutTerminator(text)).toBe(left);
  }
});
