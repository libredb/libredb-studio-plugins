/** The one walk over a statement's code, and the checks every connection makes. */
import { describe, expect, test } from "bun:test";
import { checkText, type Token, tokensOf } from "../../src/statement";

const shown = (text: string): string[] =>
  [...tokensOf(text)].map((token: Token) => (token.kind === "literal" ? "'" : `${token.kind[0]}:${token.text}`));

describe("tokens", () => {
  test.each([
    ["select 1", ["w:select", "w:1"]],
    ["select `a``b`.c", ["w:select", "n:a`b", "s:.", "w:c"]],
    ["'a\\';b' \"c\\\";\" 'x''y'", ["'", "'", "'"]],
    // A backslash is a character like another inside backticks.
    ["`a\\`;b", ["n:a\\", "s:;", "w:b"]],
    ["a -- b;\nc", ["w:a", "w:c"]],
    ["a -- b\rc", ["w:a"]],
    ["a /* b; /* c */ d", ["w:a", "w:d"]],
    ["a /*+ hint() */ b", ["w:a", "w:b"]],
    ["a[;]b", ["w:a", "s:[", "s:;", "s:]", "w:b"]],
    ["größe日本 x\u3000y", ["w:größe日本", "w:x\u3000y"]],
    ["1.5e3", ["w:1", "s:.", "w:5e3"]],
    ["'open", ["o:'"]],
    ['a "open', ["w:a", 'o:"']],
    ["a `open", ["w:a", "o:`"]],
    ["a /* open", ["w:a", "o:/*"]],
    ["# a $$b$$", ["s:#", "w:a", "s:$", "s:$", "w:b", "s:$", "s:$"]],
  ])("%s", (text, expected) => {
    expect(shown(text)).toEqual(expected);
  });
});

describe("a statement is sent", () => {
  test.each([
    "select 1",
    "select 1;",
    "select 1 ; ; -- done",
    "select ';' from `a;b` /* ; */",
    "insert into t values (now, 1)",
    "used",
    "set 'a' 'b'",
    "select 'open",
  ])("%s", (text) => {
    expect(checkText(text)).toBeUndefined();
  });
});

describe("a statement is refused", () => {
  test.each([
    ["", "holds no statement"],
    [" \n\t", "holds no statement"],
    ["select 1; select 2", "only the first statement"],
    ["select 1 $$; drop table t $$", "only the first statement"],
    ["select 1;select 2;", "only the first statement"],
    [";select 1", "only the first statement"],
    ["select 1\0;drop table t", "NUL character"],
    ["use power", "USE would not hold"],
    ["/* c */ Use `power`;", "USE would not hold"],
    ["set timezone 'UTC'", "SET TIMEZONE would not hold"],
    ["set first_day_of_week 1", "SET FIRST_DAY_OF_WEEK would not hold"],
    [`select '${"é".repeat(2_097_152)}'`, "has 4,194,313 bytes, and TDengine takes 4,194,304"],
  ])("%#", (text, told) => {
    expect(checkText(text)).toContain(told);
    expect(checkText(text)).toEndWith("Nothing was sent.");
  });
});

test.each(["(", "/*", "'", "`", '"', "\\'", "-", "[", "é", "a ", "``", "''"])(
  "4 MiB of %s take less than a second",
  (part) => {
    const text = part.repeat(Math.floor(4_194_304 / Buffer.byteLength(part)));
    const started = performance.now();
    checkText(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  },
);
