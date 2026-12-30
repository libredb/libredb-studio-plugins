/**
 * CUBRID's own way of cutting a text into words, strings and comments, as far as the package reads a statement.
 *
 * Measured on the server: `--` and `//` start a comment anywhere, directly behind a token too, and end at a line feed or
 * a carriage return. A block comment ends at the first end behind its start, and one that is open ends with the text. A
 * hint, which has a `+` behind the start of a comment, is a list of words that ends where the comment does. A quote is
 * escaped by doubling it and by nothing else, `[` and a backtick open a quoted name whose closing sign has no escape,
 * and only a blank, a tab, a line feed and a carriage return stand between words.
 */

export type TokenKind = "word" | "name" | "string" | "number" | "sign" | "open" | "unknown";

export interface Token {
  /** `open` is a quote that is not closed, and `unknown` a character this reader has no meaning for. */
  readonly kind: TokenKind;
  /** A word in upper case, a quoted name as it stands between its quotes, and a sign as it is. */
  readonly text: string;
  /** Where it starts and ends in the text. */
  readonly at: number;
  readonly end: number;
}

const BLANKS = /[\t\n\r ]+/y;
const LINE_END = /[\n\r]/g;
/** The server takes every byte above ASCII into a name; a letter, a mark and a digit are what this reader knows. */
const WORD = /[A-Za-z_#\p{L}][A-Za-z0-9_#\p{L}\p{M}\p{Nd}]*/uy;
/** A `$` directly before a number makes it an amount of money. */
const NUMBER = /0[xX][0-9A-Fa-f]+|0[bB][01]+|\$?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/y;
const LOWER_CASE = /[a-z]+/g;
const SIGNS: ReadonlySet<string> = new Set("()[]{},.;:?+-*/%=<>!|&^~@");
/** What closes each sign that opens a quoted run. */
const CLOSES: ReadonlyMap<string, string> = new Map([
  ["'", "'"],
  ['"', '"'],
  ["`", "`"],
  ["[", "]"],
]);

function matchAt(pattern: RegExp, text: string, at: number): string | undefined {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0];
}

/** The server folds ASCII letters alone, so no other letter becomes one of a word it knows. */
export const upperCased = (text: string): string => text.replace(LOWER_CASE, (letters) => letters.toUpperCase());

/** Where the comment or white space at `at` ends: `at` where none stands there. */
function blankEnd(text: string, at: number): number {
  const blanks = matchAt(BLANKS, text, at);
  if (blanks !== undefined) return at + blanks.length;
  if (text.startsWith("--", at) || text.startsWith("//", at)) {
    LINE_END.lastIndex = at + 2;
    return LINE_END.exec(text) === null ? text.length : LINE_END.lastIndex;
  }
  if (!text.startsWith("/*", at)) return at;
  const end = text.indexOf("*/", at + 2);
  return end === -1 ? text.length : end + 2;
}

/** Where the quoted run that opens at `at` ends, or undefined where it is open. */
function quotedEnd(text: string, at: number, closes: string): number | undefined {
  const doubles = closes === "'" || closes === '"';
  for (let end = text.indexOf(closes, at + 1); end !== -1; end = text.indexOf(closes, end + 2)) {
    if (!doubles || text[end + 1] !== closes) return end + 1;
  }
  return undefined;
}

function tokenAt(text: string, at: number): Token {
  const sign = text[at] as string;
  const closes = CLOSES.get(sign);
  if (closes !== undefined) {
    const end = quotedEnd(text, at, closes);
    if (end === undefined) return { kind: "open", text: sign, at, end: text.length };
    return { kind: sign === "'" ? "string" : "name", text: sign === "'" ? "" : text.slice(at + 1, end - 1), at, end };
  }
  const number = matchAt(NUMBER, text, at);
  if (number !== undefined) return { kind: "number", text: number, at, end: at + number.length };
  const word = matchAt(WORD, text, at);
  if (word !== undefined) return { kind: "word", text: upperCased(word), at, end: at + word.length };
  return { kind: SIGNS.has(sign) ? "sign" : "unknown", text: sign, at, end: at + 1 };
}

/** The tokens of `text`, without its white space and comments. */
export function* tokensOf(text: string): Generator<Token> {
  let at = codeStart(text, 0);
  while (at < text.length) {
    const token = tokenAt(text, at);
    yield token;
    at = codeStart(text, token.end);
  }
}

/** Where the code of `text` starts from `at` on; its length where it has none. */
function codeStart(text: string, at: number): number {
  for (;;) {
    const end = blankEnd(text, at);
    if (end === at) return at;
    at = end;
  }
}

/** The first words of `text`, up to `most` and to the first token that is none. */
export function firstWords(text: string, most: number): readonly string[] {
  const words: string[] = [];
  for (const { kind, text: word } of tokensOf(text)) {
    if (kind !== "word" || words.length === most) break;
    words.push(word);
  }
  return words;
}

/** The word `text` starts with behind its opening parentheses, empty where that is none. */
export function openingWord(text: string): string {
  for (const token of tokensOf(text)) if (!isSign(token, "(")) return token.kind === "word" ? token.text : "";
  return "";
}

export const isSign = (token: Token | undefined, sign: string): boolean =>
  token?.kind === "sign" && token.text === sign;
export const isWord = (token: Token | undefined, word: string): boolean =>
  token?.kind === "word" && token.text === word;
