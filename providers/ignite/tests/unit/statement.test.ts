/** The text of a statement as both engines read it, and what no connection sends. */
import { describe, expect, test } from "bun:test";
import { checkText, leadOf, tokensOf, wordOf } from "../../src/statement";

const sent = (text: string): string | undefined => {
  const checked = checkText(text);
  return "sql" in checked ? checked.sql : undefined;
};
const refusal = (text: string): string => {
  const checked = checkText(text);
  return "refusal" in checked ? checked.refusal : "sent";
};
const SECOND = "Send one statement at a time";

describe("a semicolon", () => {
  test("ends a statement, and nothing is behind it but space and comments", () => {
    for (const end of [";", ";;", "; ", ";\n-- c\n", ";/* c */", " ; // c"]) {
      expect(sent(`SELECT 1${end}`)?.trimEnd()).toBe("SELECT 1");
    }
    expect(refusal("SELECT 1; SELECT 2")).toStartWith(SECOND);
    for (const second of ["(DELETE FROM T)", "'a'", '"a"', "1", "/*"]) {
      expect(refusal(`SELECT 1; ${second}`)).toStartWith(SECOND);
    }
    expect(refusal(";SELECT 1")).toStartWith(SECOND);
  });

  test.each([
    "SELECT ';' , 'a'';b'",
    'SELECT ";", "a"";b" FROM T',
    "SELECT `;` FROM T",
    "SELECT 1 -- ; x",
    "SELECT 1 // ; x",
    "SELECT 1 /* ; */, 2",
    "SELECT 1 -- ;\r, 2",
    "SELECT 1 // ;\n, 2",
  ])("in %j is no end", (text) => {
    expect(sent(text)).toBe(text);
  });

  test("behind the end of a line comment, a flat one or a backslash is one", () => {
    for (const text of [
      "SELECT 1 -- c\n; DROP TABLE T",
      "SELECT 1 -- c\r; DROP TABLE T",
      "SELECT 1 // c\n; DROP TABLE T",
    ]) {
      expect(refusal(text)).toStartWith(SECOND);
    }
    expect(refusal("SELECT /* /* */ 1; DROP TABLE T /* */ */")).toStartWith(SECOND);
    expect(refusal("SELECT 'a\\'; DROP TABLE T --'")).toStartWith(SECOND);
  });
});

test("a text without a statement says so", () => {
  for (const text of ["", "  \n", "-- c", "/* c */", ";", " ; ; "]) {
    expect(refusal(text)).toBe("The editor holds no statement. Nothing was sent.");
  }
});

test("a quote the engines read differently is not sent, in every place it may stand", () => {
  for (const text of ["SELECT $$a'b$$", "SELECT 1$$a$$", "SELECT\n$$ x", "SELECT E'\\'', 1", "SELECT e'a\\\\b'"]) {
    expect(refusal(text)).toStartWith("The two engines of Ignite read ");
  }
  for (const text of ["SELECT E'a'", "SELECT 'a\\'", "SELECT V AS a$$b FROM T", "SELECT '$$'", "SELECT E 'a\\b'"]) {
    expect(sent(text)).toBe(text);
  }
});

describe("a comment the engines end at different places is not sent", () => {
  test("a hint with a sign in it that one of them reads as code", () => {
    for (const hint of [
      "A('b*/')",
      'A("b*/")',
      "A(`b`)",
      "A('b)",
      "A 'b' 'c",
      "A('b\\\\')",
      "A('b/c')",
      "A -- b\n",
      "A // b\n",
      "A /* b",
      "A * B",
    ]) {
      for (const text of [`SELECT /*+ ${hint} */ 1`, `DELETE /*+${hint}*/ FROM T`]) {
        expect([text, refusal(text)]).toEqual([
          text,
          "The two engines of Ignite read this hint differently. Write only names, numbers and texts in single quotes into a hint. Nothing was sent.",
        ]);
      }
    }
  });

  test("one of three stars", () => {
    expect(refusal("SELECT 1 /***/ + 1")).toBe(
      "The two engines of Ignite read /***/ differently. Write the comment without the third star. Nothing was sent.",
    );
  });

  test("and every other one is", () => {
    for (const text of [
      "SELECT /*+ QUERY_ENGINE('calcite') */ 1",
      "SELECT /*+ NO_INDEX(TBL1='IDX2'), FORCE_INDEX(IDX2, \"Idx1\") */ * FROM TBL1",
      "SELECT /*+ MERGE_JOIN(PUBLIC.TBL2), HASH_JOIN */ 1",
      "SELECT /*+ DISABLE_RULE('A-B', 'C''D'),\n ENFORCE_JOIN_ORDER */ 1",
      "SELECT /*+*/ 1",
      "SELECT /**/ 1 /****/ /** it's */ /* a 'b */",
      "SELECT 1 /* + 'a' */ -- /*+ 'a\n, 2",
      "SELECT 1 //***/",
      "SELECT '/***/ /*+ // */'",
    ]) {
      expect(sent(text)).toBe(text);
    }
  });
});

describe("a sign nobody sees", () => {
  test("is refused outside of quotes and comments, wherever it stands", () => {
    for (const sign of [
      "\u00a0",
      "\ufeff",
      "\u200b",
      "\u2003",
      "\u3000",
      "\u2060",
      "\0",
      "\u0085",
      "\u2028",
      "\u3164",
    ]) {
      const code = `U+${sign.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
      for (const text of [`${sign}SELECT 1`, `SELECT 1${sign}`, `SELECT CAST(A AS${sign}OTHER)`, `SELECT 1;${sign}`]) {
        expect(refusal(text)).toStartWith(`This text holds the character ${code} outside of quotes`);
      }
      for (const text of [`SELECT '${sign}'`, `SELECT "a${sign}" FROM T`, `SELECT 1 /*${sign}*/`]) {
        expect(sent(text)).toBe(text);
      }
    }
    for (const text of ["SELECT\t1\r\n,\f2", "SELECT çığ, 名 FROM T"]) expect(sent(text)).toBe(text);
  });
});

test("a parameter is refused, since no value is sent for it", () => {
  for (const text of ["SELECT ?", "SELECT ?1", "DELETE FROM T WHERE A = ?"]) {
    expect(refusal(text)).toStartWith("This package sends no values for parameters.");
  }
  for (const text of ["SELECT '?'", 'SELECT "?" FROM T', "SELECT 1 -- ?"]) expect(sent(text)).toBe(text);
});

describe("the first words", () => {
  test("of a transaction and of the drivers' own statements are told as what they are", () => {
    for (const text of ["BEGIN", "commit", "ROLLBACK", "SAVEPOINT a", "START TRANSACTION", "/* c */ Begin"]) {
      expect(refusal(text)).toStartWith("Each statement is carried out by itself");
    }
    for (const text of ["COPY FROM 'a' INTO T (A) FORMAT CSV", "SET STREAMING ON"]) {
      expect(refusal(text)).toStartWith("Only the JDBC and ODBC drivers");
    }
    for (const text of ["START X", "SET X 1", "SELECT BEGIN FROM T", "(BEGIN)"]) expect(sent(text)).toBe(text);
  });
});

test("a statement of more than 1 MB is not sent, counted in bytes", () => {
  expect(refusal(`SELECT '${"é".repeat(600_000)}'`)).toBe(
    "This statement has 1,200,009 bytes, more than the 1,048,576 this package sends. Nothing was sent.",
  );
});

describe("the code of a text", () => {
  test("is its words, names, values and signs", () => {
    expect(tokensOf(`Sel_1 "a""b" \`c\` 'v' 12 ſ $ /* c */ 'open`)).toEqual([
      { kind: "word", text: "Sel_1" },
      { kind: "name", text: 'a"b' },
      { kind: "name", text: "c" },
      { kind: "literal" },
      { kind: "literal" },
      { kind: "word", text: "ſ" },
      { kind: "sign", text: "$" },
      { kind: "open", text: "'" },
    ]);
    const texts = tokensOf("1.5e+3INTO .5E1x 1.AND 2.e1 3..b 1eX").map((token) => ("text" in token ? token.text : ""));
    expect(texts).toEqual(["", "INTO", "", "x", "", "AND", "", "", ".", "b", "", "eX"]);
    for (const number of ["1L", "20l", "0x", "0x1F", "0XfF"]) {
      expect(tokensOf(`${number}INTO`)).toEqual([
        { kind: "open", text: number },
        { kind: "word", text: "INTO" },
      ]);
    }
    expect(tokensOf("a /* open").at(-1)).toEqual({ kind: "open", text: "/*" });
    expect(tokensOf('"open').at(-1)).toEqual({ kind: "open", text: '"' });
  });

  test("has its lead behind WITH and every bracket", () => {
    const lead = (text: string): string | undefined => {
      const tokens = tokensOf(text);
      return wordOf(tokens[leadOf(tokens)]);
    };
    expect(lead("((select 1))")).toBe("SELECT");
    expect(lead("WITH a AS (SELECT 1), b (x) AS (SELECT (2)) DELETE FROM T")).toBe("DELETE");
    expect(lead("WITH RECURSIVE a(x) AS (SELECT 1) (SELECT 2)")).toBe("SELECT");
    expect(lead("WITH a AS (SELECT 1)")).toBeUndefined();
  });
});
