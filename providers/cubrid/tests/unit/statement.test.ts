/** What is sent of a statement, what no statement may be, and the place in it that the server's words name. */
import { describe, expect, test } from "bun:test";
import { charsetOf } from "../../src/charset";
import { encodeStatement, positionOf, STATEMENT_MAX_BYTES } from "../../src/statement";
import { firstWords, tokensOf } from "../../src/tokens";
import positions from "../fixtures/positions.json";

const utf8 = charsetOf("utf-8");
const thrown = (statement: string, charset = utf8): string => {
  try {
    encodeStatement(statement, charset);
  } catch (error) {
    return (error as Error).message;
  }
  return "";
};

describe("the text that is sent", () => {
  test("is the statement as it stands, in the database's encoding", () => {
    expect(encodeStatement("SELECT 'ü' -- x", utf8)).toEqual(Buffer.from("SELECT 'ü' -- x"));
    expect(encodeStatement("SELECT 'ü'", charsetOf("iso-8859-1"))).toEqual(Buffer.from("SELECT 'ü'", "latin1"));
  });

  test("is refused where the encoding lacks one of its characters", () => {
    expect(thrown("SELECT 'ş'", charsetOf("iso-8859-1"))).toContain("holds a character");
  });

  test("is refused where it ends at a NUL character", () => {
    expect(thrown("DELETE FROM t\0 WHERE id = 1")).toContain("NUL");
  });

  test("is refused past 1 MiB, counted in bytes", () => {
    const filled = (length: number, letter: string): string => `SELECT '${letter.repeat(length)}'`;
    expect(thrown(filled(STATEMENT_MAX_BYTES - 9, "a"))).toBe("");
    expect(thrown(filled(STATEMENT_MAX_BYTES - 8, "a"))).toContain("1 MiB");
    expect(thrown(filled(STATEMENT_MAX_BYTES / 2, "ü"))).toContain("1 MiB");
  });

  test("is refused where it holds no statement", () => {
    for (const text of ["", "  ", ";", "; ;", "-- a", "/* a */;"]) expect(thrown(text)).toContain("no statement");
  });

  test("is refused where a second statement stands behind a semicolon", () => {
    for (const text of [
      "SELECT 1; SELECT 2",
      "SELECT 1;;DELETE FROM t",
      ";SELECT 1",
      "CREATE TABLE a (b INT); SELECT 1",
    ]) {
      expect(thrown(text)).toContain("one statement");
    }
    for (const text of ["SELECT 1;", "SELECT 1; ; -- a; b", "SELECT ';'", "SELECT 1 /* ; a */", "SELECT [a;b]"]) {
      expect(thrown(text)).toBe("");
    }
  });

  test("may hold a routine's body", () => {
    for (const start of ["CREATE", "create or replace"]) {
      expect(thrown(`${start} FUNCTION f() RETURN INT AS BEGIN x := 1; RETURN 1; END;`)).toBe("");
      expect(thrown(`${start} /* a */ PROCEDURE p AS BEGIN NULL; END;`)).toBe("");
    }
  });

  test("is refused where it changes how a statement is read", () => {
    for (const text of [
      "SET SYSTEM PARAMETERS 'no_backslash_escapes=no'",
      "set /* a */ system parameters 'lock_timeout=1; ANSI_QUOTES=no'",
      "PREPARE s FROM 'SET SYSTEM PARAMETERS ''ansi_quotes=no'''",
    ]) {
      expect(thrown(text)).toContain("how statements are read");
    }
    expect(thrown("SET SYSTEM PARAMETERS 'lock_timeout=1'")).toBe("");
    expect(thrown("SELECT 'ansi_quotes=no'")).toBe("");
  });
});

describe("the place of a fault", () => {
  /** Where the server counts another column than the text has, so nothing is said. */
  const UNTOLD = [
    "SELECT /* abcd */ 1, FROM x",
    "SELECT /* ğğğğ */ 1, FROM x",
    "SELECT /*+ RECOMPILE */ 1, FROM x",
    "SELECT /*+ ORDERED USE_NL(a) */ 1, FROM x",
    "SELECT x.y, FROM x",
    "SELECT 1 FROM db_root WHERE (",
  ];

  test("is the one the server means, or none", () => {
    expect(positions.length).toBeGreaterThanOrEqual(30);
    for (const { statement, words } of positions) {
      const at = positionOf(statement, words, utf8);
      if (UNTOLD.includes(statement)) expect([statement, at]).toEqual([statement, undefined]);
      else if (statement.startsWith("/*+")) expect(at).toBe(1);
      else
        expect([statement, at]).toEqual([
          statement,
          statement.lastIndexOf("FROM", statement.indexOf(" WHERE a") >>> 0) + 1,
        ]);
    }
  });

  test("is none where the words name none or another text", () => {
    expect(positionOf("SELECT 1", "Syntax error", utf8)).toBeUndefined();
    expect(positionOf("SELECT 1", "In line 1, column 8", utf8)).toBeUndefined();
    expect(positionOf("SELECT 1", "In line 9, column 9 unexpected 'x'", utf8)).toBeUndefined();
    expect(positionOf("SELECT 1", "In line 1, column 8 unexpected 'x'", utf8)).toBeUndefined();
    expect(positionOf("SELECT 1", "In line 1, column 8 unexpected '1'", utf8)).toBe(8);
  });
});

describe("the words of a statement", () => {
  test("are cut as the server cuts them", () => {
    const cut = [...tokensOf("Select a.b,'it''s'[x y]\"q\"\"r\"`z`1.5e3 0xAf // n\r<= #t")].map(
      ({ kind, text }) => `${kind} ${text}`,
    );
    expect(cut).toEqual([
      "word SELECT",
      "word A",
      "sign .",
      "word B",
      "sign ,",
      "string ",
      "name x y",
      'name q""r',
      "name z",
      "number 1.5e3",
      "number 0xAf",
      "sign <",
      "sign =",
      "word #T",
    ]);
  });

  test("fold ASCII letters alone, so no other letter makes a word of the grammar", () => {
    expect([...tokensOf("ınto ſet")].map(({ text }) => text)).toEqual(["ıNTO", "ſET"]);
  });

  test("are told up to the first token that is none", () => {
    expect(firstWords("/* a */ create Or replace [x] y", 9)).toEqual(["CREATE", "OR", "REPLACE"]);
    expect(firstWords("a b c", 2)).toEqual(["A", "B"]);
    expect(firstWords("", 2)).toEqual([]);
  });
});
