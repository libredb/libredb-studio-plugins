/**
 * The gate: what a read-only connection sends, what no connection sends, and that the word it reads is the word the
 * server will read.
 */
import { describe, expect, test } from "bun:test";
import type { CratedbError } from "../../src/errors";
import { frontOf, refuseWrite } from "../../src/read-only";

const refusalOf = (text: string, readOnly = true, isPlan = false): string | undefined => {
  try {
    refuseWrite({ readOnly, text, isPlan });
    return undefined;
  } catch (error) {
    expect((error as CratedbError).kind).toBe("refused-before-send");
    return (error as Error).message;
  }
};
const READ_ONLY = "and this connection is read-only: turn off Read-only in its settings to run it. Nothing was sent.";
const NO_WORD = "A statement begins with a word of the letters A to Z.";
const NO_STATEMENT = "The editor holds no statement. Nothing was sent.";

describe("a text that reads goes out on every connection", () => {
  test.each([
    "select 1",
    "SELECT 1",
    "sElEcT(1)",
    "select/**/1",
    "select--x\n1",
    'select"a" from t',
    "select'a'",
    "select*from t",
    "select.5",
    "with a as (select 1) select * from a",
    "values (1)",
    "show tables",
    "explain select 1",
    "explain analyze select 1",
    "EXPLAIN ANALYZE WITH a AS (SELECT 1) SELECT * FROM a",
    "explain verbose values (1)",
    "explain (analyze, costs false) select 1",
    "explain/**/(\n)\tselect 1",
    "explain analyze -- insert\n select 1",
    "-- insert into t\nselect 1",
    "-- insert into t\rselect 1",
    "/* insert */ select 1",
    "/* /* */ select 1",
    "\r\n\t select 1",
    "select insert from delete",
  ])("%j", (text) => {
    expect([refusalOf(text), refusalOf(text, false)]).toEqual([undefined, undefined]);
  });
});

describe("a text that may write goes out on a connection that is not read-only alone", () => {
  test.each([
    ...["insert into t values (1)", "update t set a = 1", "delete from t", "copy t to directory '/tmp'", "kill all"],
    ...["create table t (a int)", "drop table t", "refresh table t", "set global x = 1", "begin", "grant dql to a"],
    ...["explain insert into t values (1)", "explain analyze insert into t values (1)", "explain copy t from 'x'"],
    ...["explain", "explain analyze", "explain (select 1)", "explain (a) (b) select 1", "explain explain select 1"],
    ...["explain analyze verbose select 1", "explain show tables", "explain selects", "explain /* select 1"],
    // No blank to the server, which reads what is in front of it as a part of the word.
    ...["/* select */ insert into t values (1)", "-- select\ninsert into t values (1)", "selects", "table t"],
  ])("%j", (text) => {
    expect(refusalOf(text)).toEndWith(READ_ONLY);
    expect(refusalOf(text, false)).toBeUndefined();
  });

  test("the refusal names the word, and no more than a part of a long one", () => {
    expect(refusalOf("Insert into secret_table values (1)")).toBe(`INSERT is not a read, ${READ_ONLY}`);
    expect(refusalOf("explain analyze /* a */ insert into t values (1)")).toBe(
      `EXPLAIN INSERT is not a read, ${READ_ONLY}`,
    );
    expect(refusalOf("x".repeat(5_000))).toBe(`${"X".repeat(40)} is not a read, ${READ_ONLY}`);
  });
});

describe("a text whose first word is not clear goes nowhere", () => {
  test.each([
    // The server folds these to ASCII, and Studio, which asks before a write, does not.
    ...["\u0131nsert into t values (1)", "in\u017fert into t values (1)", "INSERT\u0131 into t", "select\u00e9 1"],
    ...[
      "select\u{1f600} 1",
      "select\u00a01",
      "\ufeffselect 1",
      "\fselect 1",
      "\vselect 1",
      "\u00a0select 1",
      "\u2028select 1",
    ],
    ...["select_ 1", "select1", "select@x", "select$1", "drop_table t"],
    ...["(select 1)", ";select 1", "'select'", '"select"', "1", "$$select$$", "@select", "/ select 1", "-select 1"],
    "-- a\fselect\n\u0131nsert",
  ])("%j", (text) => {
    expect(refusalOf(text)).toStartWith(NO_WORD);
    expect(refusalOf(text, false)).toStartWith(NO_WORD);
  });

  test.each(["", " \r\n\t", "-- select 1", "/* select 1", "/* a */ -- b", "/*", "/* x */ /* select 1 *"])(
    "%j is no statement",
    (text) => {
      expect([refusalOf(text), refusalOf(text, false)]).toEqual([NO_STATEMENT, NO_STATEMENT]);
    },
  );
});

describe("a plan", () => {
  test.each(["select 1", "with a as (select 1) select * from a", "values (1)"])("of %j goes out", (text) => {
    expect(refusalOf(text, true, true)).toBeUndefined();
  });

  test.each(["insert into t values (1)", "copy t from 'x'"])("of %j needs a connection that writes", (text) => {
    expect(refusalOf(text, true, true)).toEndWith(READ_ONLY);
    expect(refusalOf(text, false, true)).toBeUndefined();
  });

  test.each(["delete from t", "update t set a = 1", "show tables", "analyze", "explain select 1", "drop table t"])(
    "of %j is none of CrateDB's",
    (text) => {
      expect(refusalOf(text, false, true)).toMatch(
        /^CrateDB has no plan of [A-Z]+, only of a query, an INSERT or a COPY\./,
      );
    },
  );
});

test("the word is found where the statement starts", () => {
  const text = "/* a */ -- b\n  Explain (analyze) -- c\n /* d */ select 1";
  expect(frontOf(text)).toEqual({ start: 15, word: "EXPLAIN", isRead: true, explained: "SELECT" });
  expect(frontOf("explain insert")).toEqual({ start: 0, word: "EXPLAIN", isRead: false, explained: "INSERT" });
});

describe("a text of 1 MiB", () => {
  /** The shortest of a few readings, since a busy machine makes one of them longer and none shorter. */
  const shortest = (text: string): number =>
    Math.min(
      ...Array.from({ length: 5 }, () => {
        const started = performance.now();
        frontOf(text);
        return performance.now() - started;
      }),
    );
  const PIECES = [" ", "\n", "--", "-- \n", "/*", "/**/", "*/", "(", "explain ", "explain (", "a", "a\u00e9", "é", "$"];
  test.each(PIECES)("of %j is read in a time that grows with its length alone", (piece) => {
    const long = piece.repeat(Math.ceil(1_048_576 / piece.length));
    const [whole, half] = [shortest(long), shortest(long.slice(0, long.length / 2))];
    // A reading that looks back costs four times as much for twice the text.
    expect(whole).toBeLessThan(Math.max(half * 3.5, 30));
  });

  test.each(PIECES)("of %j behind EXPLAIN too", (piece) => {
    const long = `explain ${piece.repeat(Math.ceil(1_048_576 / piece.length))}`;
    expect(shortest(long)).toBeLessThan(Math.max(shortest(long.slice(0, long.length / 2)) * 3.5, 30));
  });
});
