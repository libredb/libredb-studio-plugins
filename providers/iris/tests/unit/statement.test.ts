/** The one statement of a text: what the lexer takes for code, what is refused on every connection, and the mark. */
import { describe, expect, test } from "bun:test";
import { IrisError } from "../../src/errors";
import { readStatement, takesMark, withMark } from "../../src/statement";

function refusal(text: string): string {
  try {
    readStatement(text);
  } catch (error) {
    if (!(error instanceof IrisError)) throw error;
    expect(error.kind).toBe("refused-before-send");
    expect(error.message).toEndWith("Nothing was sent.");
    return error.message;
  }
  throw new Error(`not refused: ${text}`);
}

const words = (text: string): readonly string[] => readStatement(text).tokens.map((token) => token.text);

describe("one statement", () => {
  test("a write behind an operator bracket is refused, though a splitter that pairs brackets sees one statement", () => {
    for (const read of [
      "SELECT Name FROM Sample.Person WHERE Name [ 'Q'",
      "SELECT Name FROM Sample.Person WHERE Name [ 'Q' OR Name [ 'R'",
      "SELECT Name FROM Sample.Person WHERE Name ] 'Q'",
      "SELECT 17 # 7",
    ]) {
      expect(readStatement(read).verb).toBe("SELECT");
      expect(refusal(`${read}; DELETE FROM Sample.Person`)).toContain("takes one statement");
    }
  });

  test("one closing semicolon is taken off, with what stands behind it", () => {
    expect(readStatement("SELECT 1;").text).toBe("SELECT 1");
    expect(readStatement("SELECT 1 ; -- done\n /* so */ ").text).toBe("SELECT 1 ");
    expect(readStatement("SELECT ';' AS a, \"b;\" /* ; */ -- ;").text).toBe("SELECT ';' AS a, \"b;\" /* ; */ -- ;");
    expect(refusal("SELECT 1;;")).toContain("takes one statement");
  });

  test.each(["", "  \n", "-- only\n", "/* only */", ";", "( ( "])("a text without a statement: %j", (text) => {
    expect(refusal(text)).toBe("There is no statement to run. Nothing was sent.");
  });

  test("a line comment ends at a line feed and at nothing else", () => {
    expect(words("SELECT 1 -- c\r, 2")).toEqual(["SELECT", "1"]);
    expect(words("SELECT 1 -- c\u2028, 2\v, 3\n, 4")).toEqual(["SELECT", "1", ",", "4"]);
    expect(words("SELECT 1--2\n AS a")).toEqual(["SELECT", "1", "AS", "A"]);
  });

  test("a block comment does not nest, and one that is open is refused", () => {
    expect(words("SELECT /* /* */ 1")).toEqual(["SELECT", "1"]);
    expect(refusal("SELECT 1 /* open")).toContain("does not end");
    expect(refusal("SELECT 1 /*")).toContain("does not end");
    expect(words("SELECT /*+ a */ /*! b */ 1")).toEqual(["SELECT", "1"]);
  });

  test("a comment that may be over behind its third sign is refused, and so is what it would hide", () => {
    for (const text of [
      "SELECT 1 /*/",
      "/*/ DELETE FROM t /**/ SELECT 1",
      "SELECT 1 /*/ , T.F(1) /**/",
      "/*/*/ SELECT 1",
    ]) {
      expect(refusal(text)).toBe(
        "A comment that begins with /*/ can be read in two ways. Put a space behind its /*. Nothing was sent.",
      );
    }
    expect(words("SELECT /**/ 1 /* / */ /***/, '/*/'")).toEqual(["SELECT", "1", ",", "'/*/'"]);
  });

  test("a comment the server takes for an instruction is refused", () => {
    expect(refusal('SELECT 1 /*#OPTIONS {"SelectMode":1} */')).toContain("/*#");
    expect(refusal("SELECT 1 /*#TAG studio-0-1 */")).toContain("/*#");
    expect(words("SELECT '/*#TAG x */'")).toEqual(["SELECT", "'/*#TAG x */'"]);
  });

  test("quotes are doubled, a backslash is plain, and an open quote is refused", () => {
    expect(words(String.raw`SELECT 'a\', 'b''c', "d""e"`)).toEqual([
      "SELECT",
      String.raw`'a\'`,
      ",",
      "'b''c'",
      ",",
      '"d""e"',
    ]);
    expect(refusal("SELECT 'a''")).toContain("quote");
    expect(refusal("SELECT '")).toContain("quote");
    expect(refusal('SELECT "a')).toContain("quote");
  });

  test("a long quoted text of doubled quotes is read", () => {
    expect(words(`SELECT '${"''".repeat(200_000)}'`)).toHaveLength(2);
  });
});

describe("what does not hold from one request to the next", () => {
  test.each([
    "START TRANSACTION",
    "SET TRANSACTION READ ONLY",
    "SET OPTION SUPPORT_DELIMITED_IDENTIFIERS = FALSE",
    "commit",
    "ROLLBACK",
    "SAVEPOINT a",
    "%INTRANSACTION",
    "LOCK TABLE a IN SHARE MODE",
    "UNLOCK TABLE a IN SHARE MODE",
    "USE DATABASE a",
    "DECLARE c CURSOR FOR SELECT 1",
    "OPEN c",
    "FETCH c",
    "CLOSE c",
  ])("%s", (text) => {
    expect(refusal(text)).toContain("would not hold for the next one");
    expect(refusal(`/* a */ -- b\n(${text})`)).toContain("would not hold for the next one");
  });

  test("a column of such a name behind the first word is none", () => {
    expect(readStatement("SELECT lock, open FROM t").verb).toBe("SELECT");
  });
});

describe("variables and parameters", () => {
  test.each(["SELECT id FROM t WHERE id = :id", "SELECT id INTO :a FROM t", "SELECT 1::VARCHAR", "SELECT (:a)"])(
    "a name behind a colon: %s",
    (text) => expect(refusal(text)).toContain("behind a colon"),
  );

  test("a question mark outside quotes", () => {
    expect(refusal("SELECT ? AS a")).toContain("A ? stands for a parameter");
    expect(words("SELECT '?' AS \"?\"")).toHaveLength(4);
  });

  test("the colon of a pair in JSON_OBJECT is no variable, and a variable in one still is", () => {
    for (const fine of [
      "SELECT JSON_OBJECT('k':n, 'm' :n) FROM t",
      "SELECT JSON_OBJECT('k':JSON_OBJECT('i':1), 'm':COALESCE(a, b)) FROM t",
      "SELECT json_object ( UPPER(a) : 1 ) FROM t",
    ]) {
      expect(readStatement(fine).verb).toBe("SELECT");
    }
    for (const held of [
      "SELECT JSON_OBJECT('k'::n) FROM t",
      "SELECT JSON_OBJECT('k':1 :n) FROM t",
      "SELECT JSON_OBJECT('k':1, :n) FROM t",
      "SELECT JSON_OBJECT(:n) FROM t",
      "SELECT JSON_OBJECT('k' || :n) FROM t",
      "SELECT JSON_OBJECT('k':UPPER(:n)) FROM t",
      "SELECT JSON_OBJECT('k':1) FROM t WHERE a = :n",
      "SELECT JSON_ARRAY('k':1) FROM t",
    ]) {
      expect(refusal(held)).toContain("behind a colon");
    }
  });
});

describe("characters", () => {
  test("a letter the server reads as one of ASCII is refused, and any other is part of a name", () => {
    expect(refusal("\u0131nsert INTO t (n) VALUES (1)")).toContain("without its dot");
    expect(refusal("\u017felect 1")).toContain("without its dot");
    expect(refusal("SELECT \u212a FROM t")).toContain("without its dot");
    expect(readStatement("SELECT 1 AS über")).toMatchObject({ foreign: true });
    expect(readStatement("SELECT 1 AS \"\u0131\", '\u00a0' -- \u00a0\u0131")).toMatchObject({ foreign: false });
  });

  test.each(["\u00a0", "\u3000", "\ufeff", "\u2028", "\u001c", "\u200b"])("a space of another kind: %j", (space) => {
    expect(refusal(`SELECT${space}1`)).toContain("no-break space");
  });

  test("a character of code 0, half of a character and a text past the bound", () => {
    expect(refusal("SELECT '\0'")).toContain("code 0");
    expect(refusal("SELECT '\ud800'")).toContain("half of a character");
    expect(refusal(`SELECT '${"a".repeat(1_048_576)}'`)).toContain("larger than 1 MiB");
  });

  test("a word of letters that only look like ASCII is no verb", () => {
    expect(readStatement("\uff33ELECT 1")).toMatchObject({ foreign: true, verb: "\uff33ELECT" });
  });
});

describe("the body of a routine", () => {
  test.each([
    "CREATE PROCEDURE N.P() BEGIN INSERT INTO a (n) VALUES (:x); UPDATE a SET n = 1; END",
    'create or replace function N.F() RETURNS INTEGER LANGUAGE OBJECTSCRIPT { set x="}" ; \'\n quit 1 }',
    "CREATE TRIGGER t AFTER INSERT ON a LANGUAGE PYTHON { x = '?' }",
    "CREATE QUERY q() BEGIN SELECT 1; END",
    "CREATE METHOD m() LANGUAGE OBJECTSCRIPT { do ##class(a).b() }",
  ])("is kept whole: %s", (text) => {
    const statement = readStatement(`${text} ;\n`);
    expect(statement).toMatchObject({ text, verb: "CREATE" });
    expect(takesMark(statement)).toBe(false);
  });

  test("another CREATE is read as every statement is", () => {
    expect(refusal("CREATE TABLE procedure_log (n INTEGER); DROP TABLE a")).toContain("takes one statement");
    expect(refusal('CREATE "PROCEDURE" a; DROP TABLE a')).toContain("takes one statement");
  });
});

describe("the mark", () => {
  test("stands behind the six words that can run long, on a line of its own", () => {
    for (const text of ["SELECT 1", "WITH a AS (SELECT 1) SELECT * FROM a", "(SELECT 1)", "insert into a values (1)"]) {
      expect(takesMark(readStatement(text))).toBe(true);
    }
    for (const text of ["UPDATE a SET b = 1", "DELETE FROM a", "CALL a.b()"]) {
      expect(takesMark(readStatement(text))).toBe(true);
    }
    for (const text of ["DROP TABLE a", "EXPLAIN SELECT 1", "TUNE TABLE a", '"SELECT" 1']) {
      expect(takesMark(readStatement(text))).toBe(false);
    }
    expect(withMark("SELECT 1 -- a", "studio-0-1")).toBe("SELECT 1 -- a\n/*#TAG studio-0-1 */");
  });
});
