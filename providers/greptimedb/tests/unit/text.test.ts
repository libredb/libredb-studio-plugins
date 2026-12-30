/** The reader of a text: how many statements it holds, what its pieces are, and what it refuses to read. */
import { expect, test } from "bun:test";
import { NAME, NUMBER, piecesOf, SIGN, TEXT, WORD } from "../../src/text";
import { growthOf, QUADRATIC } from "../helpers/growth";

const LETTERS: Record<number, string> = { [WORD]: "w", [NAME]: "n", [TEXT]: "t", [NUMBER]: "0", [SIGN]: "s" };

/** Each piece as the letter of its kind and its own text. */
function read(text: string): readonly string[] {
  const { kinds, starts, ends } = piecesOf(text);
  return kinds.map((kind, at) => `${LETTERS[kind]} ${text.slice(starts[at], ends[at])}`);
}

test.each<[string, number]>([
  ["", 0],
  [" \t\r\n", 0],
  ["-- nothing", 0],
  ["/* nothing */;;", 0],
  ["SELECT 1", 1],
  ["SELECT 1;", 1],
  ["; SELECT 1;;", 1],
  ["SELECT 1; SELECT 2", 2],
  ["SELECT 1; -- ; SELECT 2\n", 1],
  ["SELECT 1 -- a\r; SELECT 2", 1],
  ["SELECT 1 -- a\u2028; SELECT 2", 1],
  ["SELECT 1 -- a\n; SELECT 2", 2],
  ["SELECT /* ; */ 1", 1],
  ["SELECT /* /* */ 1; SELECT 2 /* */", 2],
  ["SELECT /*! ; */ 1", 1],
  ["SELECT /*/ ; */ 1", 1],
  ["SELECT '; SELECT 2'", 1],
  ["SELECT 'it''s; SELECT 2'", 1],
  ["SELECT 'a\\'; SELECT 2", 2],
  ["SELECT E'a\\'; SELECT 2", 2],
  ["SELECT N'a\\'; SELECT 2", 2],
  ['SELECT 1 AS "; SELECT 2"', 1],
  ['SELECT 1 AS "a""; SELECT 2"', 1],
  ["SELECT 1 AS `; SELECT ``2`", 1],
  ["SELECT $$; SELECT 2$$", 1],
  ["SELECT $a$; $$ $b$ SELECT 2$a$", 1],
  ["SELECT $1$; SELECT 2$1$", 1],
  ["SELECT $1; SELECT $2", 2],
  ["SELECT a$$; SELECT b$$", 2],
  ["SELECT 1 # 2; SELECT 2", 2],
  ["SELECT 1 // 2; SELECT 2", 2],
  ["SELECT X'00ff'; SELECT x''", 2],
  ["TQL EVAL (0, 1, '1s') up; SELECT 2", 1],
  ['tql eval (0, 1, \'1s\') label_replace(up, "a", "\\"; b", "c", "d")', 1],
  ["SELECT 1; TQL EVAL (0, 1, '1s') up; SELECT 2", 3],
])("%j holds %i statements", (text, statements) => {
  expect(piecesOf(text).statements).toBe(statements);
});

test("each piece has its kind", () => {
  expect(read("SELECT a.b, 1.5e3, $1, 'x''y', \"q\"\"r\", `s`, $t$ u $t$ FROM #v@w$ WHERE é = 0x1F;")).toEqual([
    ...["w SELECT", "w a", "s .", "w b", "s ,", "0 1", "s .", "0 5", "w e3", "s ,", "s $1", "s ,", "t 'x''y'", "s ,"],
    ...[
      'n "q""r"',
      "s ,",
      "n `s`",
      "s ,",
      "t $t$ u $t$",
      "w FROM",
      "w #v@w$",
      "w WHERE",
      "w é",
      "s =",
      "0 0",
      "w x1F",
      "s ;",
    ],
  ]);
});

test("the operator @@ is one sign with a space behind it, and refused without", () => {
  expect(read("SELECT a @@ 'x', b @@  c")).toEqual([
    ...["w SELECT", "w a", "s @@", "t 'x'", "s ,", "w b", "s @@", "w c"],
  ]);
  for (const behind of ["'x'", "\n'x'", "\t'x'", "/**/'x'", '"x"', "$$x$$", "@ 'x'", ""]) {
    expect(() => piecesOf(`SELECT a @@${behind}`)).toThrow("A @ in line 1 stands beside a sign");
  }
});

test("a statement of TQL is read to the end of its first brackets", () => {
  expect(read("TQL EVAL (now(), 1, '1s') up{a=\"\\\"\"} ; '")).toEqual([
    ...["w TQL", "w EVAL", "s (", "w now", "s (", "s )", "s ,", "0 1", "s ,", "t '1s'", "s )"],
  ]);
  expect(read("TQL EXPLAIN up + '")).toEqual(["w TQL", "w EXPLAIN", "w up", "s +"]);
  expect(piecesOf("TQL EVAL (0, 1, '1s') up").isTql).toBe(true);
  expect(piecesOf("SELECT 1; TQL EVAL (0, 1, '1s') up").isTql).toBe(false);
});

const UNSEEN = [
  0x00, 0x01, 0x0b, 0x0c, 0x1b, 0x7f, 0x85, 0xa0, 0xad, 0x1680, 0x2003, 0x200b, 0x200e, 0x2028, 0x202e, 0x3000, 0xfeff,
];

test.each(UNSEEN)("the unseen sign %i is refused in code alone", (code) => {
  const sign = String.fromCodePoint(code);
  const name = `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
  const sentence = `This text holds a sign that cannot be seen (${name}) in line 2. Type a space in its place. Nothing was sent.`;
  for (const text of [`\n${sign}SELECT 1`, `SELECT\n1${sign}`, `SELECT\na${sign}b`, `SELECT\n1 ${sign} 2`]) {
    expect(() => piecesOf(text)).toThrow(sentence);
  }
  for (const text of [
    `SELECT '${sign}'`,
    `SELECT "${sign}"`,
    `SELECT $$${sign}$$`,
    `/*${sign}*/ SELECT 1`,
    `--${sign}\nSELECT 1`,
  ]) {
    expect(piecesOf(text).statements).toBe(1);
  }
});

test.each<[string, string]>([
  ["SELECT\n 'a", "A quote that opens in line 2 does not close."],
  ["SELECT 'a''", "A quote that opens in line 1 does not close."],
  ['SELECT "a', "A quote that opens in line 1 does not close."],
  ["SELECT `a", "A quote that opens in line 1 does not close."],
  ["SELECT $$a$", "A quote that opens in line 1 does not close."],
  ["SELECT $a$ $A$", "A quote that opens in line 1 does not close."],
  ["SELECT /* a", "A comment that opens in line 1 does not close."],
  ["SELECT /*/", "A comment that opens in line 1 does not close."],
  ["SELECT $é", "A $ in line 1 stands beside a sign this package does not read there."],
  ["SELECT $a€", "A $ in line 1 stands beside a sign this package does not read there."],
  ["SELECT $é$a$é$", "A $ in line 1 stands beside a sign this package does not read there."],
  ["SELECT é$a", "A $ in line 1 stands beside a sign this package does not read there."],
  ["SELECT 1 #'a'", "A # in line 1 stands beside a sign this package does not read there."],
  ["SELECT 1 <#'a'", "A # in line 1 stands beside a sign this package does not read there."],
  ['SELECT @"a"', "A @ in line 1 stands beside a sign this package does not read there."],
  ["SELECT 1 |/'a'", "A | in line 1 stands beside a sign this package does not read there."],
  ["SELECT X'\\'; SELECT 2 --'", "A binary value in line 1 holds more than hexadecimal digits."],
  ["SELECT x'0g'", "A binary value in line 1 holds more than hexadecimal digits."],
  ["SELECT X'00''11'", "A binary value in line 1 holds more than hexadecimal digits."],
])("%j is refused", (text, sentence) => {
  expect(() => piecesOf(text)).toThrow(`${sentence} Nothing was sent.`);
});

test.each(["/*", "*/", "(", "'", '"', "`", "$", "$a ", "$a$", "--", "-\n", "é", "a ", ";", "\n", "x'", "#a"])(
  "a long text of %j is read once",
  (sign) => {
    const growth = growthOf((size) => {
      try {
        piecesOf(sign.repeat(size));
      } catch (error) {
        expect((error as Error).message).toEndWith("Nothing was sent.");
      }
    }, 100_000);
    expect(growth).toBeLessThan(QUADRATIC);
  },
);
