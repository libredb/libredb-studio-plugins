/** How a text is read as the server reads it, and what no connection sends. */
import { describe, expect, test } from "bun:test";
import { checkText, sortOf, type Token, tokensOf } from "../../src/statement";

/** A text's code on one line: words as they are, names in guillemets, a literal as `'`, a number as `0`. */
function code(text: string): string {
  const shown = (token: Token): string => {
    switch (token.kind) {
      case "word":
        return token.text;
      case "name":
        return `«${token.text}»`;
      case "literal":
        return "'";
      case "number":
        return "0";
      case "sign":
        return token.text;
      case "open":
        return `open ${token.text}`;
    }
  };
  return [...tokensOf(text)].map(shown).join(" ");
}

describe("the walk", () => {
  test.each([
    ["select 1", "select 0"],
    ["'a;b''c(' x", "' x"],
    [`"a;b""c(" x`, `«a;b"c(» x`],
    ["[a;b(] x", "«a;b(» x"],
    ["[a]]", "«a» ]"],
    ["['a] ']'", "«'a» '"],
    ["a -- b ; '\n c", "a c"],
    ["a -- b\r c", "a"],
    ["a -- b\u2028 c", "a"],
    ["a /* b ; ' /* c */ d", "a d"],
    ["a /* b", "a open /*"],
    ["'a", "open '"],
    ['"a', 'open "'],
    ["[a", "open ["],
    ["a\\'b", "a \\ open '"],
    ["1INTO", "0 INTO"],
    ["1.INTO", "0 INTO"],
    ["1e+5FROM", "0 FROM"],
    ["1eX", "0 eX"],
    ["1e+X", "0 e + X"],
    [".5e-3x", "0 x"],
    ["1.2.3", "0 0"],
    ["0x10", "0 x10"],
    ["a.b", "a . b"],
    ["_a", "_ a"],
    ["a$b#c", "a $ b # c"],
    ["naïve Ünal ıNTO", "naïve Ünal ıNTO"],
    ["e\u0301a", "e\u0301a"],
    ["a\u00a0b", "a \u00a0 b"],
    ["a\u3000b\u2028c", "a \u3000 b \u2028 c"],
    ["a\fb\vc", "a \f b \v c"],
    ["a\u{1F600}b", "a \u{1F600} b"],
    ["{fn UCASE('a')}", "{ fn UCASE ( ' ) }"],
    ["", ""],
  ])("reads %j as %j", (text, read) => {
    expect(code(text)).toBe(read);
  });

  test("reads on from anywhere in a text of a million signs", () => {
    let count = 0;
    for (const _ of tokensOf("(".repeat(1_000_000))) count += 1;
    expect(count).toBe(1_000_000);
  });
});

describe("a text no connection sends", () => {
  const NOT_KEPT = "Each run has a session of its own, so this would not hold for the next one.";

  test.each([
    ["COMMIT", "Each statement is committed as it ends"],
    ["commit work", "Each statement is committed as it ends"],
    ["/* a */ Rollback;", "Each statement is committed as it ends"],
    ["OPEN SCHEMA s", `${NOT_KEPT} Set Schema in the connection.`],
    ["close -- x\n schema", `${NOT_KEPT} Set Schema in the connection.`],
    ["ALTER SESSION SET TIME_ZONE='UTC'", "Each run has a session of its own"],
    ["impersonate u", "Each run has a session of its own"],
    ["", "The editor holds no statement."],
    [" -- only a comment", "The editor holds no statement."],
    ["select 1\0", "This statement holds a NUL character"],
  ])("%j", (text, sentence) => {
    expect(checkText(text)).toStartWith(sentence);
    expect(checkText(text)).toEndWith("Nothing was sent.");
  });

  test("is longer than four mebibytes, counted as they are sent", () => {
    expect(checkText(`'${"x".repeat(4_194_302)}'`)).toBeUndefined();
    expect(checkText(`'${"x".repeat(4_194_303)}'`)).toBe(
      "This statement has 4,194,305 bytes, and this package sends 4,194,304 at the most. Nothing was sent.",
    );
    expect(checkText(`'${"é".repeat(2_097_152)}'`)).toStartWith("This statement has 4,194,306 bytes");
  });
});

test.each([
  "select 1",
  "ALTER SYSTEM SET TIME_ZONE='UTC'",
  "open",
  "select commit from t",
  '"COMMIT"',
  "COMMITS",
  "create table commit_log (i int)",
])("%j is sent", (text) => {
  expect(checkText(text)).toBeUndefined();
});

test.each([
  ["insert into t values (1)", "statement"],
  ["execute script s()", "script"],
  ["/* a */ Execute Script s()", "script"],
  ["export t into local csv file 'a'", "export"],
  ["import into t from local csv file 'a'", "import"],
  ["insert into t select * from (import from local csv file 'a')", "import"],
  ["select 'import', \"IMPORT\" from t -- import", "statement"],
  ["create view v as select execute from export", "statement"],
  ["recompress table t", "upkeep"],
  ["/* a */ Reorganize schema s", "upkeep"],
] as const)("%j is of the sort %s", (text, sort) => {
  expect(sortOf(text)).toBe(sort);
});
