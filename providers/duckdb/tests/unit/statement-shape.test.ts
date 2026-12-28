/**
 * The refusal the DuckDB session makes before the engine reads a statement, read under the DuckDB grammar.
 */
import { describe, expect, test } from "bun:test";
import { DUCKDB_UNICODE_SPACE_SENTENCE, mayWrite, unicodeSpaceRefusal } from "../../src/statement-shape";

/** The characters DuckDB 1.5.5 reads as a space between two code words, measured one by one. */
const SPACES = [
  "\u00A0",
  "\u2000",
  "\u2001",
  "\u2002",
  "\u2003",
  "\u2004",
  "\u2005",
  "\u2006",
  "\u2007",
  "\u2008",
  "\u2009",
  "\u200A",
  "\u200B",
  "\u202F",
  "\u205F",
  "\u2060",
  "\u3000",
  "\uFEFF",
];

describe("unicodeSpaceRefusal", () => {
  test("each space DuckDB reads as white space is refused between two code words, also in INSERT OR REPLACE", () => {
    for (const space of SPACES) {
      expect(unicodeSpaceRefusal(`SELECT${space}1`)).toBe(DUCKDB_UNICODE_SPACE_SENTENCE);
      expect(unicodeSpaceRefusal(`INSERT${space}OR${space}REPLACE INTO t VALUES (1, 'new', NULL)`)).toBe(
        DUCKDB_UNICODE_SPACE_SENTENCE,
      );
      expect(unicodeSpaceRefusal(`INSERT OR${space}REPLACE INTO t VALUES (1, 'new', NULL)`)).toBe(
        DUCKDB_UNICODE_SPACE_SENTENCE,
      );
      expect(unicodeSpaceRefusal(`${space}SELECT 1`)).toBe(DUCKDB_UNICODE_SPACE_SENTENCE);
    }
  });

  test("the same character inside a string, a dollar string, a quoted name or a comment is not refused", () => {
    for (const space of SPACES) {
      for (const sql of [
        `SELECT '${space}'`,
        `SELECT $$${space}$$`,
        `SELECT $tag$${space}$tag$`,
        `SELECT 1 AS "a${space}b"`,
        `SELECT 1 -- ${space}`,
        `/* ${space} */ SELECT 1`,
        `/* a /* nested ${space} */ still */ SELECT 1`,
      ]) {
        expect(unicodeSpaceRefusal(sql)).toBeUndefined();
      }
    }
  });

  test("a line comment ends at the line feed even after a backslash, so a space on the next line is refused", () => {
    // DuckDB 1.5.5 ends a `--` comment at the line feed and ran the INSERT OR REPLACE below, replacing row 1.
    // Spark's grammar continues a backslash-ended line comment past the line feed, so under it the space is a comment's.
    for (const space of SPACES) {
      expect(unicodeSpaceRefusal(`-- a\\\nSELECT${space}1`)).toBe(DUCKDB_UNICODE_SPACE_SENTENCE);
      expect(unicodeSpaceRefusal(`-- a\\\nINSERT${space}OR${space}REPLACE INTO t VALUES (1, 'new', NULL)`)).toBe(
        DUCKDB_UNICODE_SPACE_SENTENCE,
      );
    }
  });

  test("a /*+ comment is a comment, so the same character inside it is not refused", () => {
    // DuckDB 1.5.5 reads `/*+ ... */` as a comment and answers 1. Spark's grammar reads it as an optimizer hint, code.
    for (const space of SPACES) {
      expect(unicodeSpaceRefusal(`SELECT /*+ x${space} */ 1`)).toBeUndefined();
    }
  });

  test("the contents of a subscript are code, so the same character there is refused", () => {
    expect(unicodeSpaceRefusal("SELECT [1,\u00A02][1]")).toBe(DUCKDB_UNICODE_SPACE_SENTENCE);
    expect(unicodeSpaceRefusal("SELECT [[1],[\u3000 2]][2]")).toBe(DUCKDB_UNICODE_SPACE_SENTENCE);
    expect(unicodeSpaceRefusal("SELECT m['\u00A0']")).toBeUndefined();
  });

  test("ordinary white space, the characters DuckDB does not read as a space and a statement with none are not refused", () => {
    // Measured on 1.5.5: with U+0085, U+1680, U+180E, U+200C, U+200D, U+2028 or U+2029 between SELECT and 1 the
    // statement is a Parser Error, so DuckDB and Studio's reader agree that none of them is a space.
    expect(unicodeSpaceRefusal("SELECT\t1\r\nFROM t\f")).toBeUndefined();
    for (const other of ["\u0085", "\u1680", "\u180E", "\u200C", "\u200D", "\u2028", "\u2029"]) {
      expect(unicodeSpaceRefusal(`SELECT${other}1`)).toBeUndefined();
    }
    expect(unicodeSpaceRefusal("")).toBeUndefined();
  });

  test("an unclosed subscript is read to the end of the text once, however many brackets open", () => {
    const text = `SELECT ${"[".repeat(20_000)}1`;
    expect(unicodeSpaceRefusal(text)).toBeUndefined();
    expect(unicodeSpaceRefusal(`${text}\u00A0`)).toBe(DUCKDB_UNICODE_SPACE_SENTENCE);
  });
});

describe("mayWrite", () => {
  test.each([
    "WITH a AS (INSERT INTO t VALUES (1) RETURNING i) SELECT * FROM a",
    "WITH a AS (UPDATE t SET i = 2 RETURNING i) SELECT * FROM a",
    "with a as (delete from t returning i) select * from a",
    "WITH a AS (TRUNCATE t) SELECT 1",
    "WITH a AS (MERGE INTO t USING s ON t.i = s.i WHEN MATCHED THEN DO NOTHING RETURNING i) SELECT * FROM a",
    "WITH a AS (COPY t TO 'out.csv') SELECT 1",
  ])("%s", (sql) => {
    expect(mayWrite(sql)).toBe(true);
  });

  // Studio's reader takes each of these strings and comments for longer than DuckDB does, over the word that writes.
  test.each([
    ["a string that ends in a backslash", String.raw`WITH a AS (SELECT split_part(p, '\', 1) AS p FROM s), `],
    ["one before an apostrophe in a comment", String.raw`WITH a AS (SELECT '\' AS p /* it's one */), `],
    ["a string in which a backslash escapes a quote", String.raw`WITH a AS (SELECT E'\'' AS p), `],
    ["a comment that a carriage return ends", "WITH a AS (SELECT 1 AS p -- it's one\r), "],
  ])("a write after %s", (_what, before) => {
    expect(mayWrite(`${before}b AS (INSERT INTO t SELECT p FROM a RETURNING p) SELECT * FROM b`)).toBe(true);
  });

  test("a statement that DuckDB is handed as a value, which need not stand in the text, may", () => {
    expect(mayWrite("PRAGMA json_execute_serialized_sql(getvariable('statement'))")).toBe(true);
  });

  test("a query that names no such word does not", () => {
    for (const sql of ["SELECT * FROM t", "WITH a AS (SELECT inserted, last_update FROM t) FROM a"]) {
      expect(mayWrite(sql)).toBe(false);
    }
  });
});
