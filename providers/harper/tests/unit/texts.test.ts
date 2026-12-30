/** What a text is read as, what is sent for it, and what is not sent at all. */
import { describe, expect, test } from "bun:test";
import { readText, withoutLoneIn } from "../../src/texts";
import { growthOf, QUADRATIC } from "../helpers/growth";
import { refusedIn } from "../helpers/refused";

const sent = (text: string): string => readText(text).statement;
const refusal = (text: string): string => refusedIn(() => readText(text));

describe("what is sent", () => {
  test.each([
    ["SELECT * FROM shop.dog", "SELECT * FROM shop.dog"],
    ["select\t*\nfrom shop.dog -- all\n;", "SELECT *\nfrom shop.dog"],
    ["-- first\n/* and */ ; SELECT 1", undefined],
    ["-- first\n/* and */ SELECT id FROM `my-db`.`my table`", "SELECT id FROM `my-db`.`my table`"],
    ["SELECT/**/id/* a */FROM t", "SELECT id FROM t"],
    ["SELECT a-/**/-b FROM t", "SELECT a- -b FROM t"],
    ["SELECT(1)", "SELECT (1)"],
    ["SELECT '-- no comment', \"/* nor this */\" FROM t;;", "SELECT '-- no comment', \"/* nor this */\" FROM t"],
    ["SELECT 'it''s'", "SELECT 'it''s'"],
    ["SELECT 'C:\\dir\\n', 'q\"q', 'a[b]`c'", "SELECT 'C:\\dir\\n', 'q\"q', 'a[b]`c'"],
    [
      "SELECT 'I\u015f\u0131k \ud83d\udc36', `s\u00fct` FROM t",
      "SELECT 'I\u015f\u0131k \ud83d\udc36', `s\u00fct` FROM t",
    ],
    ["DELETE", "DELETE"],
    ["DELETE FROM t -- the odd one\rWHERE id = 1", "DELETE FROM t  WHERE id = 1"],
    ["DELETE FROM t --\r\nWHERE id = 1", "DELETE FROM t  WHERE id = 1"],
    ["DELETE FROM t /* / */ WHERE id = 1 /* */", "DELETE FROM t   WHERE id = 1"],
  ])("%j", (text, statement) => {
    if (statement === undefined) expect(refusal(text)).toContain("only the first statement");
    else expect(sent(text)).toBe(statement);
  });

  test("the parts stand where they are said to", () => {
    const { statement, tokens } = readText("/* a */ insert\n\n into /* b */ `a b` ( id ) VALUES ('x', 1.5) ; ");
    expect(`${statement}`).toBe("INSERT into   `a b` ( id ) VALUES ('x', 1.5)");
    expect(tokens.map(({ kind, at, end }) => [kind, statement.slice(at, end)])).toEqual([
      ["word", "INSERT"],
      ["word", "into"],
      ["name", "`a b`"],
      ["sign", "("],
      ["word", "id"],
      ["sign", ")"],
      ["word", "VALUES"],
      ["sign", "("],
      ["text", "'x'"],
      ["sign", ","],
      ["number", "1.5"],
      ["sign", ")"],
    ]);
  });

  test("a number a double keeps", () => {
    const text = "SELECT 9007199254740991, -5.5e3, .5, 1., 0.1, 2.5E-3, 007";
    expect(sent(text)).toBe(text);
  });
});

describe("what is not sent", () => {
  test.each([
    ["", "holds no statement"],
    ["DELETE FROM t /*/ WHERE id = 1 /*/", "Put a space behind the /*"],
    ["/*/ SELECT 1 /*/ DELETE FROM t", "Put a space behind the /*"],
    [" ;; -- x", "holds no statement"],
    ['SELECT "a""b"', "in single quotes"],
    ["SELECT \"a''b\"", "in single quotes"],
    ["SELECT 1; DELETE FROM shop.dog", "only the first statement"],
    ["SELECT 1 /* open", "not closed"],
    ["SELECT 'open", "not closed"],
    ['SELECT "open', "not closed"],
    ["SELECT `open", "not closed"],
    ["SEL\0ECT 1", "cannot be sent as it is"],
    ["SELECT '\ud800'", "cannot be sent as it is"],
    ["SELECT ``a``", "Two backticks"],
    ["SELECT `a'b` FROM t", "cannot be written in Harper's SQL"],
    ['SELECT `a"b` FROM t', "cannot be written in Harper's SQL"],
    ["SELECT `a--b` FROM t", "cannot be written in Harper's SQL"],
    ["SELECT `a/*b` FROM t", "cannot be written in Harper's SQL"],
    ["SELECT `a[b` FROM t", "cannot be written in Harper's SQL"],
    ["SELECT `a\\b` FROM t", "cannot be written in Harper's SQL"],
    ["SELECT [id] FROM t", "a name in backticks: `name`"],
    ["SELECT 'a\\'b'", "backslash before a quote"],
    ["SELECT 'C:\\' FROM t", "backslash before a quote"],
    ['SELECT "C:\\"', "backslash before a quote"],
    ["SELECT N'a'", "Write the text without it"],
    ["SELECT x'41'", "Write the text without it"],
    ["SELECT dept->name FROM t", "SEARCH_JSON('name', attribute)"],
    ['SELECT SEARCH_JSON($[name in ["a"]], b) FROM t', "Write it in quotes"],
    ["SELECT SEARCH_JSON( [1], b) FROM t", "Write it in quotes"],
    ["SELECT 9007199254740993", "Harper would round 9007199254740993. Write it in quotes for a BigInt attribute."],
    ["SELECT 1e400", "as a name. Write it with a point: 1.0e400."],
    ["SELECT 1e3", "Harper 5.3 reads 1e3 as a name. Write it with a point: 1.0e3."],
    ["SELECT 1.0e400", "Harper would round 1.0e400."],
    ["SELECT 0.12345678901234567891", "about 15 digits"],
    ...[
      "$$x$$",
      "$a",
      "@x",
      "?",
      ":a",
      "{x:1}",
      "#",
      "a!b",
      "a::INT",
      "~a",
      "a ^ b",
      "1 \\ 2",
      "0x10",
      "1a",
      "a & b",
    ].map((form) => [`SELECT ${form} FROM t`, "sign outside of quotes"]),
    ...["\u00a0", "\u200b", "\u202e", "\ufeff", "\f", "\v", "\u2028", "\u00e9"].map((unit) => [
      `SELECT a${unit}b FROM t`,
      "sign outside of quotes",
    ]),
  ])("%j", (text, reason) => {
    expect(refusal(text as string)).toContain(reason as string);
  });

  test("more than 1 MiB", () => {
    expect(refusal(`SELECT '${"\u00e9".repeat(524_288)}'`)).toContain("larger than 1 MiB");
  });

  test("a long run of digits that ends in a letter, read once", () => {
    const growth = growthOf((size) => {
      expect(refusal(`SELECT ${"1".repeat(size)}a`)).toContain("sign outside of quotes");
    }, 25_000);
    expect(growth).toBeLessThan(QUADRATIC);
  });

  test("a refusal repeats no more than a piece of a number", () => {
    expect(refusal(`SELECT ${"9".repeat(5_000)}`).length).toBeLessThan(200);
  });
});

describe("an IN of one value", () => {
  const sent = (text: string): string => withoutLoneIn(readText(text)).statement;

  test.each([
    [
      "SELECT `id`, COUNT(*) AS `key_rows` FROM `shop`.`dog` WHERE `id` IN ('k') GROUP BY `id`",
      "SELECT `id`, COUNT(*) AS `key_rows` FROM `shop`.`dog` WHERE `id` = 'k' GROUP BY `id`",
    ],
    ["DELETE FROM shop.dog WHERE a in(5)", "DELETE FROM shop.dog WHERE a = 5"],
    [
      "SELECT a FROM t WHERE t.a IN ('x)') AND (`b c` IN (TRUE) OR NOT c IN (1.5)) LIMIT 5",
      "SELECT a FROM t WHERE t.a = 'x)' AND (`b c` = TRUE OR NOT c = 1.5) LIMIT 5",
    ],
  ])("%s is sent as one comparison", (text, statement) => {
    expect(sent(text)).toBe(statement);
    expect(withoutLoneIn(readText(text)).tokens).toEqual(readText(statement).tokens);
  });

  test.each([
    "SELECT a FROM t WHERE a IN ('x', 'y')",
    "SELECT a FROM t WHERE a NOT IN ('x')",
    "SELECT a FROM t WHERE UPPER(a) IN ('X')",
    "SELECT a FROM t WHERE b = a IN ('x')",
    "SELECT a FROM t WHERE a + b IN (1)",
    "SELECT a FROM t WHERE a IN (b)",
    "SELECT a FROM t WHERE a IN (NULL)",
    "SELECT a FROM t WHERE a IN (-1)",
    "SELECT a FROM t WHERE a = 'b IN (1)'",
  ])("%s is sent as it is", (text) => {
    expect(sent(text)).toBe(text);
  });
});
