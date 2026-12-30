/** How Dremio takes a text apart, case by case as it was measured, and the `;` behind a statement. */
import { describe, expect, test } from "bun:test";
import { NAME, NUMBER, OPEN, oneStatement, piecesOf, type Room, SIGN, TEXT, WORD } from "../../src/reading";

const LETTER = { [WORD]: "w", [NUMBER]: "n", [NAME]: "q", [TEXT]: "t", [SIGN]: "s", [OPEN]: "o" } as Record<
  number,
  string
>;
function read(text: string): string {
  const { kinds, starts, ends } = piecesOf(text);
  return kinds.map((kind, at) => `${LETTER[kind]}:${text.slice(starts[at], ends[at])}`).join(" ");
}

describe("the pieces of a text", () => {
  test.each([
    // A number ends with its last digit.
    ["1FROM", "n:1 w:FROM"],
    ["1e5x", "n:1e5 w:x"],
    ["1e x", "n:1 w:e w:x"],
    ["1.e1.5", "n:1.e1 n:.5"],
    ["1..2", "n:1. n:.2"],
    ["0x1_0", "n:0 w:x1_0"],
    [".5", "n:.5"],
    ["a.5", "w:a n:.5"],
    ["a1.b$c", "w:a1 s:. w:b$c"],
    // Quotes are written twice, and a backslash is a sign like another.
    ["'it''s'a", "t:'it''s' w:a"],
    ["'a\\'b", "t:'a\\' w:b"],
    ['"a""b"("', 'q:"a""b" s:( o:"'],
    ["'", "o:'"],
    // A line comment ends at LF or CR, and at no other sign.
    ["1--'\r2", "n:1 n:2"],
    ["1//'\n2", "n:1 n:2"],
    ["1--\u2028 2\u0085 3", "n:1"],
    ["1-- x", "n:1"],
    // A comment is flat, and `/**` takes the next sign along.
    ["1/* /* */2", "n:1 n:2"],
    ["1/**/2", "n:1 n:2"],
    ["1/***/2", "n:1 o:/***/2"],
    ["1/***/2*/3", "n:1 n:3"],
    ["1/****/2", "n:1 n:2"],
    ["1/** */2", "n:1 n:2"],
    ["1/*", "n:1 o:/*"],
    // Outside of a comment its end is one sign, which takes the star of a multiplication along.
    ["2*/* c */3", "n:2 s:*/ s:* w:c s:*/ n:3"],
    ["2* /* c */3", "n:2 s:* n:3"],
    // A hint is code.
    ["/*+ a */", "s:/ s:* s:+ w:a s:*/"],
    ["/*+/ a */b", "w:b"],
    ["é ſum \u00d7", "w:é w:ſum s:\u00d7"],
    ["a\u00a0b\u000bc", "w:a s:\u00a0 w:b s:\u000b w:c"],
    ["`a`", "s:` w:a s:`"],
  ])("%j", (text, pieces) => {
    expect(read(text)).toBe(pieces);
  });

  test("say what stands between them", () => {
    const room: [Room, string][] = [];
    const text = "a --b\n/*c*///d\r ";
    piecesOf(text, (kind, start, end) => room.push([kind, text.slice(start, end)]));
    expect(room).toEqual([
      ["space", " "],
      ["line", "--b"],
      ["space", "\n"],
      ["block", "/*c*/"],
      ["slashes", "//d"],
      ["space", "\r "],
    ]);
  });
});

describe("the end of a statement", () => {
  const one = (text: string) => oneStatement(text, piecesOf(text));
  test.each([
    ["SELECT 1;", "SELECT 1 "],
    ["SELECT ';' ; ;--;\n;", "SELECT ';'    --;\n "],
    ["SELECT 1 /*;*/", "SELECT 1 /*;*/"],
    ["", ""],
  ])("%j is sent as %j", (text, sent) => {
    expect(one(text)).toMatchObject({ text: sent, isSeveral: false });
    expect(sent).toHaveLength(text.length);
  });

  test("code behind a `;` is a second statement, and a text without code is none", () => {
    expect(one("SELECT 1; x").isSeveral).toBe(true);
    expect(one(";SELECT 1").isSeveral).toBe(true);
    expect(one("SELECT 1; '").isSeveral).toBe(true);
    expect(one(" ;-- a\n;").isEmpty).toBe(true);
    expect(one("1").isEmpty).toBe(false);
  });
});

test("a megabyte of quotes and stars is read in a process with a heap of 256 MB and little time", async () => {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const url = (name: string) => JSON.stringify(new URL(`../../src/${name}.ts`, import.meta.url).href);
  const program = `
    const { piecesOf } = await import(${url("reading")});
    for (const each of ["'", "''", "/*", "/**/", "\\"a", "(", "1.", "a ", "--"]) piecesOf(each.repeat(1048576 / each.length));
    process.stdout.write("read");
  `;
  const child = Bun.spawn([node, "--max-old-space-size=256", "--input-type=module", "-e", program], {
    stdout: "pipe",
    timeout: 20_000,
  });
  expect(await new Response(child.stdout).text()).toBe("read");
}, 30_000);
