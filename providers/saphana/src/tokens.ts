/**
 * SAP HANA's own way of cutting a text into words, strings and comments, as far as the package reads a statement.
 *
 * Measured on the server: `--` starts a comment directly behind any token and ends at a line feed or a carriage
 * return, a block comment ends at the first end after its start, a quote is escaped by doubling it and by nothing else,
 * and there is no comment behind `#` or `//` and no string between dollar signs. A comment that starts with `/*+`
 * can be a hint, which is code with quotes and comments of its own, or a plain comment. That depends on its next
 * character and its place, so the package reads none of them.
 */

export type Token =
  | { readonly kind: "word"; readonly text: string }
  /** A quoted name, as it stands between its quotes. */
  | { readonly kind: "name"; readonly text: string }
  | { readonly kind: "string" | "number" }
  | { readonly kind: "sign"; readonly text: string };

const WHITE_SPACE = /[\t\n\f\r ]+/y;
const LINE_END = /[\n\r]/g;
const WORD = /[A-Za-z_#][A-Za-z0-9_$#]*/y;
const NUMBER = /0[xX][0-9A-Fa-f]+|(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/y;
const IN_WORD = /[A-Za-z0-9_$#]/;
/** The signs of SAP HANA's queries. A text with another one is a text this reader does not know. */
const SIGNS: ReadonlySet<string> = new Set("()[],.;:?+-*/%=<>!|");

function matchAt(pattern: RegExp, text: string, at: number): string | undefined {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0];
}

/** Where the comment or white space at `at` ends: `at` where none stands there, undefined where a comment is open. */
function blankEnd(text: string, at: number): number | undefined {
  const space = matchAt(WHITE_SPACE, text, at);
  if (space !== undefined) return at + space.length;
  if (text.startsWith("--", at)) {
    LINE_END.lastIndex = at + 2;
    return LINE_END.exec(text) === null ? text.length : LINE_END.lastIndex;
  }
  if (!text.startsWith("/*", at)) return at;
  const end = text.indexOf("*/", at + 2);
  return end === -1 ? undefined : end + 2;
}

/** Where the quoted run that opens at `at` ends, or undefined where it is open. */
function quotedEnd(text: string, at: number): number | undefined {
  const quote = text[at] as string;
  for (let end = text.indexOf(quote, at + 1); end !== -1; end = text.indexOf(quote, end + 2)) {
    if (text[end + 1] !== quote) return end + 1;
  }
  return undefined;
}

/** Why a text cannot be cut: what stands in the way, as a sentence says it, and what may be written instead. */
export class UnreadableText extends Error {
  constructor(
    message: string,
    readonly instead?: string,
  ) {
    super(message);
  }
}

/** The tokens of `text`, without its white space and comments. @throws {UnreadableText} */
export function* tokensOf(text: string): Generator<Token> {
  let at = 0;
  while (at < text.length) {
    if (text.startsWith("/*+", at)) {
      throw new UnreadableText("a comment that starts with /*+", "Write WITH HINT (...) at its end instead.");
    }
    const blank = blankEnd(text, at);
    if (blank === undefined) throw new UnreadableText("a comment that is not closed");
    if (blank > at) {
      at = blank;
      continue;
    }
    const sign = text[at] as string;
    if (sign === "'" || sign === '"') {
      const end = quotedEnd(text, at);
      if (end === undefined) throw new UnreadableText("a quote that is not closed");
      yield sign === "'" ? { kind: "string" } : { kind: "name", text: text.slice(at + 1, end - 1) };
      at = end;
      continue;
    }
    const number = matchAt(NUMBER, text, at);
    if (number !== undefined) {
      at += number.length;
      // The server reads `1FROM` as one word and `1.5FROM` as two, so neither is told apart here.
      if (IN_WORD.test(text.charAt(at))) throw new UnreadableText("a number with a letter directly behind it");
      yield { kind: "number" };
      continue;
    }
    const word = matchAt(WORD, text, at);
    if (word !== undefined) {
      yield { kind: "word", text: word.toUpperCase() };
      at += word.length;
      continue;
    }
    if (!SIGNS.has(sign))
      throw new UnreadableText("a character outside names, strings and comments that is not read here");
    yield { kind: "sign", text: sign };
    at += 1;
  }
}

/** The first word of `text` behind white space and comments, in upper case; empty where something else stands there. */
export function firstWord(text: string): string {
  return matchAt(WORD, text, codeStart(text))?.toUpperCase() ?? "";
}

/** Where the code of `text` starts; its length where it has none. */
export function codeStart(text: string): number {
  let at = 0;
  for (;;) {
    const end = blankEnd(text, at);
    // An open comment is the server's to refuse.
    if (end === undefined || end === at) return at;
    at = end;
  }
}
