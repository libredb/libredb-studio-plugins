/** What a text is read as, and that the statement alone is what is sent of it. */
import { describe, expect, test } from "bun:test";
import { RqliteError } from "../../src/errors";
import { asLiteral, readText, statementOf } from "../../src/texts";

function refusal(text: string): string {
  try {
    readText(text);
  } catch (error) {
    if (!(error instanceof RqliteError) || error.kind !== "refused-before-send") throw error;
    return error.message;
  }
  throw new Error(`nothing was refused: ${text}`);
}

const TWO = "rqlite takes one statement at a time. Run them one by one. Nothing was sent.";
const NONE = "The editor holds no statement. Nothing was sent.";
const NO_WORD = "The text does not begin with a word of SQL. Nothing was sent.";
const MARKED = "The text holds a byte order mark outside of quotes. Take it out. Nothing was sent.";
const NAMED =
  "The text holds a named parameter, and this package sends none: write the value in the statement. Nothing was sent.";

describe("the statement alone is sent", () => {
  test.each([
    "SELECT 1",
    "SELECT 1;",
    "SELECT 1;;",
    ";;SELECT 1",
    "SELECT 1; -- note",
    "SELECT 1 -- note",
    "SELECT 1 /* note */ ; /* and more */",
    "-- note\nSELECT 1",
    "/* DELETE */ SELECT 1\n",
    "/*/ note */ SELECT 1",
    "SELECT 1 /* never closed",
    "\t SELECT 1 \r\n",
  ])("%j", (text) => {
    expect(String(statementOf(text))).toBe("SELECT 1");
  });

  test("and what stands inside it is kept as it was typed", () => {
    for (const text of [
      "SELECT ';' , 'it''s', \"a;b\" FROM [c;d] -- x\n WHERE 1",
      "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET c = 1; DELETE FROM d; END",
      "SELECT /* ; */ 1",
      "(SELECT 1)",
    ]) {
      expect(String(statementOf(`${text};`))).toBe(text);
    }
  });
});

describe("a text is refused", () => {
  test("that holds two statements, or none", () => {
    const trigger = "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT CASE WHEN 1 THEN 2 END; END;";
    for (const text of ["SELECT 1; SELECT 2", "SELECT ';'; DROP TABLE t", `${trigger} DROP TABLE t`]) {
      expect(refusal(text)).toBe(TWO);
    }
    for (const text of ["", " ", ";", "-- only a note", "/* a note */ ;", "/*/ DROP TABLE t"]) {
      expect(refusal(text)).toBe(NONE);
    }
  });

  test.each([
    "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END",
    "CREATE TRIGGER begin AFTER INSERT ON a BEGIN SELECT 1; END",
    "create temp trigger t AFTER INSERT ON a BEGIN SELECT 1 AS begin; SELECT 2; end",
    "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT CASE 1 WHEN 1 THEN 2 END loop; END",
    "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1 AS end; SELECT 2; /* ; */ END",
    "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE a SET b = CASE WHEN 1 THEN 2 END; END",
    "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; -- END; it goes on\n /* END */ END",
    // SQLite refuses this one itself.
    "CREATE TRIGGER t; END",
  ])("that goes on behind the end of a trigger, whatever names stand in it: %s", (trigger) => {
    expect(String(statementOf(`${trigger}; -- note`))).toBe(trigger);
    for (const more of ["DROP TABLE t", "SELECT 1; END", "END"]) expect(refusal(`${trigger}; ${more}`)).toBe(TWO);
  });

  test("that goes on in the arguments of a module or behind any other CREATE", () => {
    for (const text of [
      "CREATE VIRTUAL TABLE f USING fts4(a, b :a(')); DROP TABLE t --')",
      "CREATE TABLE begin(a); DROP TABLE t; END",
      "CREATE VIEW trigger AS SELECT CASE 1 WHEN 1 THEN 2 END loop; DROP TABLE t",
    ]) {
      expect(refusal(text)).toMatch(/one statement at a time|named parameter/);
    }
  });

  test("with a named parameter, which SQLite reads in a way of its own", () => {
    for (const text of ["SELECT :a", "SELECT @a", "SELECT $a", "SELECT #1", "SELECT a FROM t WHERE a=:a(1)", "@a"]) {
      expect(refusal(text)).toBe(NAMED);
    }
    expect(String(statementOf("SELECT ':a', \"@a\", [$a], b$a -- #"))).toBe("SELECT ':a', \"@a\", [$a], b$a");
  });

  test("with a byte order mark outside of quotes, which SQLite passes over in front of a word", () => {
    for (const text of ["\ufeffDELETE FROM t", "SELECT \ufeffa FROM t", "SELECT a\ufeff FROM t", "SELECT 1;\ufeff"]) {
      expect(refusal(text)).toBe(MARKED);
    }
    expect(String(statementOf("/* \ufeff */ SELECT '\ufeff'"))).toBe("SELECT '\ufeff'");
  });

  test("that SQLite and the editor read differently", () => {
    for (const text of ["SELECT $$", "SELECT $a$ ; DELETE FROM t; SELECT $a$", "SELECT $$ '$$"]) {
      expect(refusal(text)).toContain("$$ or $name$ outside of quotes");
    }
    expect(String(statementOf("SELECT '$$', \"$a$\""))).toBe("SELECT '$$', \"$a$\"");
  });

  test("whose first word is hidden or none", () => {
    for (const text of ["\u00a0DELETE FROM t", "'x' DELETE", '"SELECT" 1', "1", "?", "é"]) {
      expect(refusal(text)).toBe(NO_WORD);
    }
  });

  test("with a character that ends it early or is half of one, and one that is too long", () => {
    for (const text of ["SELECT 1\0; DROP TABLE t", "SELECT '\ud800'"]) {
      expect(refusal(text)).toBe("The text holds a character that SQLite does not read. Nothing was sent.");
    }
    expect(refusal(`SELECT '${"é".repeat(524_288)}'`)).toContain("larger than 1 MiB");
  });
});

test("a text is taken apart into words, names, literals and signs, without their quotes", () => {
  const { tokens } = readText("SELECT \"a\"\"b\", `c``d`, [e], 'it''s' FROM t$1 -- x");
  expect(tokens.map(({ kind, value }) => `${kind} ${value}`)).toEqual([
    "word SELECT",
    'name a"b',
    "sign ,",
    "name c`d",
    "sign ,",
    "name e",
    "sign ,",
    "text it's",
    "word FROM",
    "word t$1",
  ]);
});

test("a literal of the package's own closes only at its end", () => {
  for (const name of ["it's", "'); DROP TABLE t; --", "a\\'b", '"', "$$"]) {
    const { tokens } = readText(`SELECT ${asLiteral(name)}`);
    expect(tokens.slice(1)).toEqual([{ kind: "text", value: name }]);
  }
});

test.each(["''", "(", "/*", "[", "--\n", "CASE ", "BEGIN;", "\\", "$", "a", "\u00e9"])(
  "a megabyte of %j is read in well under a second",
  (piece) => {
    const text = `CREATE ${piece.repeat(Math.floor(900_000 / Buffer.byteLength(piece)))}`;
    const started = performance.now();
    try {
      readText(text);
    } catch (error) {
      if (!(error instanceof RqliteError)) throw error;
    }
    expect(performance.now() - started).toBeLessThan(800);
  },
);
