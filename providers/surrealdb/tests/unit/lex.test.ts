/** The walk over a text: what each token is, what has no certain end, and that its time grows with the text alone. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { lex } from "../../src/lex";

/** The tokens as their kind and what they are written as. */
const tokensOf = (text: string) => lex(text).tokens.map(({ kind, start, end }) => `${kind} ${text.slice(start, end)}`);

describe("a token", () => {
  test.each<[string, readonly string[]]>([
    ["SELECT a_1", ["word SELECT", "word a_1"]],
    ["'a\\'b' \"c\"", ["string 'a\\'b'", 'string "c"']],
    ["`a\\`b` \u27e8c d\u27e9", ["quoted `a\\`b`", "quoted \u27e8c d\u27e9"]],
    ["$a $`b c` $\u27e8d\u27e9 $", ["param $a", "param $`b c`", "param $\u27e8d\u27e9", "op $"]],
    [
      "1 1.5 1..5 1h30m 1e5f",
      ["number 1", "number 1.5", "number 1", "op .", "op .", "number 5", "number 1h30m", "number 1e5f"],
    ],
    ["1.len()", ["number 1", "op .", "word len", "op (", "op )"]],
    ["a::b : c", ["word a", "op ::", "word b", "op :", "word c"]],
    [
      "r'a:1' d\"x\" pd'y' R'z' x'q'",
      ["string r'a:1'", 'string d"x"', "string pd'y'", "word R", "string 'z'", "word x", "string 'q'"],
    ],
    ["a / b", ["word a", "op /", "word b"]],
    ["\u00a0a\u2003b\u3000", ["word a", "word b"]],
  ])("%j", (text, tokens) => {
    expect(tokensOf(text)).toEqual([...tokens]);
  });

  test.each(["r", "u", "d", "b", "f", "s", "pd", "pt", "ts", "ivl"])(
    "the letters %s belong to the quote behind them",
    (prefix) => {
      expect(tokensOf(`${prefix}'a'`)).toEqual([`string ${prefix}'a'`]);
    },
  );
});

describe("a comment", () => {
  test.each(["-- a 'b\nc", "// a 'b\nc", "# a 'b\nc", "/* a 'b\n */c", "/* /* */c", "c -- a", "-- a\r\nc"])(
    "%j is no token",
    (text) => {
      expect(tokensOf(text)).toEqual(["word c"]);
    },
  );

  test.each(["\r", "\u0085", "\u2028", "\u2029"])("of a line with %j in it has no certain end", (end) => {
    expect(lex(`a -- b${end}c`)).toEqual({ tokens: [{ kind: "word", start: 0, end: 1 }], unclear: "a comment" });
    expect(lex(`a${end}-- b\nc`).unclear).toBeUndefined();
  });
});

describe("no certain end", () => {
  test.each([
    ["'a", "a text"],
    ["'a\\'", "a text"],
    ["d'a", "a text"],
    ["`a", "a name"],
    ["\u27e8a", "a name"],
    ["$`a", "a name"],
    ["/* a", "a comment"],
  ])("%j is %s", (text, unclear) => {
    expect(lex(text).unclear).toBe(unclear as "a text");
  });

  test.each(['r"a:[f()]"', 'r"a:{ b: 1 }"', "r'a:\\u0028'"])(
    "a record's text that holds more than a key: %j",
    (text) => {
      expect(lex(text).unclear).toBe("a text");
    },
  );

  test.each([
    "/'/",
    '/"/',
    "/`/",
    "/\u27e8/",
    "/\u27e9/",
    "/#/",
    "/--/",
    "/a/*",
    "/a//b",
    "/a\\/'/",
    "/a\\\\/*",
    "/'\\/",
  ])("a slash that may begin an expression around one: %j", (text) => {
    expect(lex(`RETURN ${text} */`).unclear).toBe("a regular expression");
  });

  test.each(["a/b", "a/b, c/d", "/a.*b/", "/a\\/b/", "a / 'b'", "a/b -- c"])("a slash in %j is an operator", (text) => {
    expect(lex(text).unclear).toBeUndefined();
  });

  test("the tokens before it are answered", () => {
    expect(lex("USE NS a; 'b").tokens).toHaveLength(4);
  });
});

test("a mebibyte of each awkward character is walked in a moment", async () => {
  const child = Bun.spawn(["bun", "--smol", join(import.meta.dir, "..", "helpers", "lex-child.ts")], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [code, answer] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  expect({ code, slow: answer }).toEqual({ code: 0, slow: "[]" });
}, 35_000);
