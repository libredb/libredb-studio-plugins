/**
 * The reader of a text, held to the server's own lexer: what each form is, what is refused in it, and that nothing of
 * it is refused inside of a quoted value that stays one.
 */
import { describe, expect, test } from "bun:test";
import { type Piece, readStatement } from "../../src/text";
import { refused } from "../helpers/refused";

const pieces = (text: string) => readStatement(text).pieces.map(({ kind, value }) => `${kind} ${value}`);
const INTERNAL = "LibreDB Studio does not open the server's internal tables.";

describe("the pieces of a text", () => {
  test("are words, names, texts, numbers and signs, each with its place", () => {
    const text = "  /* a */ SELECT `Name`, sum(n) x2 FROM t.a WHERE s='it\\'s \\\\ \\n' AND n>=1.5e3 ; ";
    const statement = readStatement(text);
    expect(statement.text).toBe("SELECT `Name`, sum(n) x2 FROM t.a WHERE s='it\\'s \\\\ \\n' AND n>=1.5e3");
    expect(pieces(text)).toEqual([
      ...["word SELECT", "name Name", "sign ,", "word sum", "sign (", "word n", "sign )", "word x2", "word FROM"],
      ...["word t", "sign .", "word a", "word WHERE", "word s", "sign =", "text it's \\ \n", "word AND", "word n"],
      ...["sign >", "sign =", "number 1.5e3"],
    ]);
    const { start, end } = statement.pieces.at(-1) as Piece;
    expect(statement.text.slice(start, end)).toBe("1.5e3");
    expect(statement.pieces.map(({ depth }) => depth).slice(3, 7)).toEqual([0, 0, 1, 0]);
  });

  test("a word may begin with a digit or hold letters of any script", () => {
    expect(pieces("DESC 1st")).toEqual(["word DESC", "word 1st"]);
    expect(pieces("DESC ünï")).toEqual(["word DESC", "word ünï"]);
    expect(pieces("DESC `@timestamp`")).toEqual(["word DESC", "name @timestamp"]);
    expect(pieces("x 5a 7 .5 1e5b")).toEqual([...["word x", "word 5a", "number 7", "sign .", "number 5", "word 1e5b"]]);
  });

  test("a number with a point or a signed exponent ends by itself, whatever stands behind it", () => {
    for (const number of ["1.5", "1.", "1e+5", "1E-5", "1.5e5", "1.e5", "1.5e-5"]) {
      for (const word of ["FROM", "limit", "_x", "\u00e9"]) {
        expect(pieces(`>${number}${word}`)).toEqual(["sign >", `number ${number}`, `word ${word}`]);
      }
    }
    expect(pieces("1.5eq")).toEqual(["number 1.5", "word eq"]);
    expect(pieces("1.5e+x")).toEqual(["number 1.5", "word e", "sign +", "word x"]);
  });

  test("a number behind a point is a part of a JSON path, and the word at its end too", () => {
    expect(pieces("j.0.limit")).toEqual(["word j", "sign .", "number 0", "sign .", "word limit"]);
    expect(pieces("j.1.5FROM")).toEqual(["word j", "sign .", "number 1", "sign .", "word 5FROM"]);
  });

  test("a quote or a backtick is not escaped by a second one", () => {
    expect(pieces("SELECT 'a''b'")).toEqual(["word SELECT", "text a", "text b"]);
    expect(pieces("SELECT `a``b`")).toEqual(["word SELECT", "name a", "name b"]);
  });

  test("a hint is read as words", () => {
    expect(pieces("SELECT id FROM t /*+ NO_DOCIDINDEX(id) */").slice(4)).toEqual([
      ...["sign /*+", "word NO_DOCIDINDEX", "sign (", "word id", "sign )", "sign */"],
    ]);
  });
});

const REFUSED: readonly (readonly [string, string])[] = [
  ["--", "Manticore has no comment that starts with --, # or //."],
  ["#", "Manticore has no comment that starts with --, # or //."],
  ["//", "Manticore has no comment that starts with --, # or //."],
  ["/*! x */", "Manticore reads /*! ... */ as a comment, and not as code."],
  ["/*", "This comment is not closed where it seems to be."],
  ["/*/", "This comment is not closed where it seems to be."],
  ["/**/", "This comment is not closed where it seems to be."],
  ["/***/", "This comment is not closed where it seems to be."],
  ["/* a **/", "This comment is not closed where it seems to be."],
  ['"a"', "Manticore quotes a text in single quotes."],
  ["; SELECT 2", "Manticore runs one statement at a time here."],
  [";;", "Manticore runs one statement at a time here."],
  ["`a b`", "A name in backticks is not closed, or holds more than letters, digits and _."],
  ["\v", "The text holds a character that is no letter, sign or space of Manticore's outside of quotes."],
];
const UNSEEN = [
  "\f",
  "\u0001",
  "\u001f",
  "\u007f",
  "\u0085",
  "\u00a0",
  "\u00ad",
  "\u200b",
  "\u200d",
  "\u2028",
  "\u3000",
];
const MORE_UNSEEN = ["\u3164", "\ufeff", "\ufe0f", "\u202e", "€", "“"];

describe("what is refused on every connection", () => {
  test.each(REFUSED)("%s outside of quotes, and not inside of them", (form, sentence) => {
    const said = refused(() => readStatement(`SELECT id FROM t ${form}`));
    expect(said).toStartWith(sentence);
    expect(said).toEndWith("Nothing was sent.");
    expect(readStatement(`SELECT id FROM t WHERE s='${form}' LIMIT 1`).pieces).toHaveLength(10);
  });

  test("a character nobody sees, in front of a word, behind it and in it", () => {
    for (const character of [...UNSEEN, ...MORE_UNSEEN]) {
      for (const text of [`${character}SHOW TABLES`, `SHOW${character}TABLES`, `SHOW TABLES${character}`]) {
        expect(refused(() => readStatement(text))).toStartWith("The text holds a character");
      }
      expect(readStatement(`SELECT id FROM t WHERE s='${character}'`).pieces).toHaveLength(8);
    }
  });

  test("a comment in a word, which the second process of the server takes out", () => {
    for (const text of ["DR/* x */OP TABLE t", "SELECT sl/* x */eep(1)", "SELECT 1/* x */2"]) {
      expect(refused(() => readStatement(text))).toBe("A comment stands inside of a word. Nothing was sent.");
    }
    expect(pieces("DROP/* x */ TABLE /* y */t")).toEqual(["word DROP", "word TABLE", "word t"]);
  });

  test("a quoted text that is open, NUL, half of a character, nothing at all and too much", () => {
    for (const text of ["SELECT 'a", "SELECT 'a\\'", "SELECT 'a\\\nb'", "SELECT '"]) {
      expect(refused(() => readStatement(text))).toStartWith("A quoted text is not closed");
    }
    expect(refused(() => readStatement("SELECT 'a\0b'"))).toStartWith("The text holds the character NUL");
    expect(refused(() => readStatement("SELECT '\ud83d'"))).toStartWith("The text holds half of a character");
    for (const text of ["", " \n", "/* a */", ";", " ; "]) {
      expect(refused(() => readStatement(text))).toStartWith("There is no statement in this text.");
    }
    expect(refused(() => readStatement(`SELECT '${"é".repeat(524_288)}'`))).toStartWith(
      "The text is larger than 1 MiB",
    );
  });

  test("a hint anywhere but behind the FROM of a SELECT", () => {
    for (const text of ["SELECT /*+ x(id) */ id FROM t", "INSERT INTO t /*+ x */ VALUES (1)", "/*+ x */ SHOW TABLES"]) {
      expect(refused(() => readStatement(text))).toStartWith("A hint, /*+ ... */, stands behind the FROM");
    }
    for (const text of [
      "SELECT id FROM t /*+ x",
      "SELECT id FROM t /*+ x /* y */ */",
      "SELECT id FROM t /*+ /*+ x */",
    ]) {
      expect(refused(() => readStatement(text))).toStartWith("This comment is not closed");
    }
  });
});

describe("the server's internal tables", () => {
  test.each([
    "SELECT * FROM t.@name",
    "SELECT * FROM t . @name",
    "SELECT * FROM t./* c */@name",
    "SELECT * FROM `t`.`@name`",
    "SELECT * FROM `t.@name`",
    "SELECT * FROM t.0.@name",
    "SELECT * FROM (SELECT * FROM t.@name)",
    "SELECT * FROM a JOIN t.@name ON a.id=t.id",
    "SELECT id FROM t FACET t.@name",
    "SELECT id FROM t /*+ x(t.@name) */",
    "DESC t.@name",
    "DESCRIBE `t` . `@name`",
    "SHOW TABLE t.@name STATUS",
    "INSERT INTO t.@name (id) VALUES (1)",
    "SELECT * FROM @@system.x",
    "SELECT * FROM @@SYSTEM.t",
    "SELECT * FROM @@ system . t",
    "SELECT * FROM @/* c */@system.x",
    "SELECT * FROM @@`system`.t",
    "SELECT * FROM `@@system.x`",
    "SELECT * FROM @`@system`.t",
    "CALL PQ('t.@name', 'x')",
    "CALL KEYWORDS('x', '@@system.x')",
    "CALL KEYWORDS('x', 't.\\@name')",
    "CREATE TABLE d type='distributed' agent='h:9312:t.@name'",
    "SELECT id FROM t WHERE MATCH('@title fox') AND s='t.@name'",
    "SELECT id FROM t WHERE s IN ('t.@name', 'b')",
    "SELECT id FROM t WHERE s='t.' @name",
    "SELECT id FROM t WHERE s='@@system.x'",
    "SELECT id FROM t WHERE s='t./* c */@name'",
    "SELECT id FROM t WHERE s='t.`@name`'",
    "SELECT id FROM t WHERE s='a. /* t.@name */ b'",
    "SELECT id FROM t WHERE s='t.@name/*' AND b='*/'",
    "SELECT id FROM t WHERE MATCH('it\\'s t.@name')",
    "SELECT id FROM t WHERE MATCH('it\\'s one. two @name')",
    "SELECT t.* FROM x . . t @name",
    "SELECT t.* FROM x . manticore . @name",
    "REPLACE INTO a SELECT id, 't.@name' AS s FROM t",
    "REPLACE INTO a SELECT id FROM t WHERE MATCH('t.@name')",
    "DESC `x` . t @name",
    "CREATE TABLE a LIKE x . t @name",
    "CALL KEYWORDS('x', 't . @name')",
    "CALL CHAT('hello', 'the t.@name', 'm')",
  ])("%s is refused", (text) => {
    expect(refused(() => readStatement(text))).toBe(INTERNAL);
  });

  test.each([
    "SELECT id FROM t WHERE MATCH('@title one. @body two') AND s='me@example.com; select one'",
    "SELECT id FROM x t WHERE t.id IN @list AND t.s='a.b'",
    "SELECT `@timestamp` FROM t WHERE @timestamp>5",
    "SELECT @@version",
    "SELECT @@session.system",
    "INSERT INTO t (id,s) VALUES (1,'me.@you')",
    "CALL PQ('t', '{\"title\":\"me.@you\"}')",
    "CALL SNIPPETS('mail me .@ home', 't', 'x')",
    "SELECT system FROM t",
    "SELECT id /* ask me. @you */ FROM t WHERE s='joe.t@example.com'",
    "SELECT @@system_time_zone",
    "SELECT id FROM t WHERE MATCH('it\\'s one. two')",
    "REPLACE INTO t (id,s) VALUES (1,'Dr. @you')",
    "UPDATE t SET s='Dr. @you' WHERE id=1",
    "CALL SNIPPETS('Dr. @you said', 't', 'x')",
  ])("%s is not", (text) => {
    expect(() => readStatement(text)).not.toThrow();
  });
});

test("the largest text of the worst signs is read at once", () => {
  const large = 1_048_570;
  const texts = ["/", "'", "(", "\\'", "`", "*", "/*", "a.", "1", "1e", "ü"].map((sign) =>
    sign.repeat(Math.floor(large / Buffer.byteLength(sign))),
  );
  const searches = ["manticore.", ". ", ".t ", "@ ", ";select ", "./*", ".*/ ", "@/**/", ". t"].map(
    (part) => `SELECT id FROM t WHERE s='${part.repeat(Math.floor((large - 40) / part.length))}'`,
  );
  for (const text of [
    ...texts,
    ...searches,
    `'${"\\n".repeat(large / 2 - 2)}'`,
    `/* ${"* ".repeat(large / 2 - 4)}*/ x`,
  ]) {
    const started = performance.now();
    try {
      readStatement(text);
    } catch (error) {
      expect((error as Error).message).toEndWith("Nothing was sent.");
    }
    expect(performance.now() - started).toBeLessThan(900);
  }
});
