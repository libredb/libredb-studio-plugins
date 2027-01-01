/** What a text is: its first word and its marks, and that nothing inside a comment, a name or a text counts. */
import { describe, expect, test } from "bun:test";
import { asksForNewRows, callsOf, holdsAnother, holdsEmit, readStatement } from "../../src/statement";

const tokens = (text: string) => readStatement(text).tokens;
const LIVE = "query_mode = 'streaming'";

describe("the first word", () => {
  test.each([
    ["SELECT 1", "read"],
    ["  \n\t select 1", "read"],
    ["-- a\nselect 1", "read"],
    ["# a\nselect 1", "other"],
    ["// a\nselect 1", "read"],
    ["/* a /* b */ c */ select 1", "read"],
    ["((select 1) union all (select 2))", "read"],
    ["With 1 AS x SELECT x", "read"],
    ["show streams", "show"],
    ["DESC devices", "show"],
    ["describe devices", "show"],
    ["EXISTS STREAM a", "show"],
    ["explain select 1", "show"],
    ["INSERT INTO a (b) VALUES (1)", "insert"],
    ["(insert into a select 1)", "insert"],
    ["CREATE STREAM a (b int8)", "other"],
    ["selecting", "other"],
    ["'select' 1", "other"],
    ["`select` 1", "other"],
    ["constructor", "other"],
    ["$$select$$", "other"],
  ] as const)("%j is one of the kind %s", (text, kind) => {
    expect(readStatement(text).kind).toBe(kind);
  });
});

describe("a read of new rows", () => {
  test.each([
    `SELECT 1 FROM a SETTINGS ${LIVE}`,
    "SELECT 1 FROM a SETTINGS max_threads=1,query_mode='streaming'",
    "select 1 settings query_mode\n=\n/* x */ 'STREAMING'",
    "SELECT 1 SETTINGS \"query_mode\" = 'streaming'",
    "SELECT 1 SETTINGS query_mode == 'streaming'",
    "SELECT 1 SETTINGS query_mode = 'stream\\ing'",
    "SELECT 1 SETTINGS query_mode = $a$streaming$a$",
  ])("is asked for by %j", (text) => {
    expect(asksForNewRows(tokens(text))).toBe(true);
  });

  test.each([
    `SELECT '${LIVE.replaceAll("'", "''")}'`,
    `SELECT 1 -- ${LIVE}`,
    `SELECT 1 // ${LIVE}`,
    `SELECT 1 /* ${LIVE} */`,
    `SELECT $$${LIVE}$$`,
    "SELECT 1 SETTINGS query_mode = 'table'",
    "SELECT query_mode, 'streaming'",
    "SELECT 1 SETTINGS my_query_mode = 'streaming'",
    "SELECT 1 SETTINGS QUERY_MODE = 'streaming'",
  ])("is not asked for by %j", (text) => {
    expect(asksForNewRows(tokens(text))).toBe(false);
  });
});

test("EMIT is a word and no text", () => {
  expect(holdsEmit(tokens("SELECT count() FROM a EMIT PERIODIC 1s"))).toBe(true);
  expect(holdsEmit(tokens("SELECT count() FROM a emit changelog"))).toBe(true);
  for (const text of ["SELECT 'EMIT'", "SELECT 1 -- EMIT", 'SELECT "emit"', "SELECT emitted"]) {
    expect(holdsEmit(tokens(text))).toBe(false);
  }
});

test("another statement is what stands behind a semicolon that is code", () => {
  for (const text of ["SELECT 1; SELECT 2", "SELECT 1;;x", "SELECT 1; '"])
    expect(holdsAnother(tokens(text))).toBe(true);
  for (const text of [
    "SELECT 1",
    "SELECT 1;",
    "SELECT 1;; ; -- a",
    "SELECT 1;\n\t\r\u00a0\u200b",
    "SELECT ';' || 'x'",
    "SELECT $t$;$t$ x",
    "SELECT `;` x",
  ]) {
    expect(holdsAnother(tokens(text))).toBe(false);
  }
});

describe("the names in front of a bracket", () => {
  test.each([
    ["SELECT * FROM file('x')", ["file"]],
    ["SELECT * FROM FILE ('x')", ["file"]],
    ["SELECT * FROM `file`('x')", ["file"]],
    ["SELECT * FROM \"File\"\n('x')", ["file"]],
    ["SELECT * FROM file/* a */('x')", ["file"]],
    ["SELECT * FROM file -- a\n('x')", ["file"]],
    ["SELECT * FROM `f\\ile`('x')", ["file"]],
    ["SELECT [file('x')]", ["file"]],
    ["SELECT 'file(1)', file, count() FROM a", ["count"]],
    ["SELECT $$file(1)$$", []],
  ] as const)("in %j", (text, names) => {
    expect(callsOf(readStatement(text)).map(({ name }) => name)).toEqual([...names]);
  });
});

describe("texts between two equal tags", () => {
  test("hold anything, and one that never closes opens nothing", () => {
    expect(tokens("$a$ ' $b$ $a$ x").map(({ kind, value }) => [kind, value])).toEqual([
      ["text", " ' $b$ "],
      ["word", "x"],
    ]);
    expect(tokens("$a$ x").map(({ value }) => value)).toEqual(["$a$", "x"]);
  });
});

test("each token knows its place in the text", () => {
  const text = "SELECT 'a b' , `c`\n-- x\n+ $$d$$ 12";
  for (const { value, at, end } of tokens(text)) expect(text.slice(at, end)).toContain(value);
  expect(tokens(text).map(({ at, end }) => text.slice(at, end))).toEqual([
    "SELECT",
    "'a b'",
    ",",
    "`c`",
    "+",
    "$$d$$",
    "12",
  ]);
});

test("a text full of openings that never close is read in the time of its length", () => {
  const began = performance.now();
  // About a third of a second with the bound on openings that are looked for, and more than twice the limit without it.
  for (const each of ["$a ", "/* ", "'\\"]) readStatement(`SELECT ${each.repeat(80_000)}`);
  expect(performance.now() - began).toBeLessThan(5_000);
});
