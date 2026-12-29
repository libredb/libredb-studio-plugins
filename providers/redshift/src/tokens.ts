/**
 * The words of a statement as the server's lexer reads them, for the read-only gate and for what the package asks of a
 * statement before it is sent.
 *
 * It is one pass, and closed: a text the server could cut in another way than this does is not read at all, and the
 * reason is said. The rules are PostgreSQL 8.0's, Redshift's ancestor, where AWS's documents say nothing else.
 */

export type TokenKind = "word" | "quoted" | "string" | "number" | "sign";

export interface Token {
  readonly kind: TokenKind;
  /** A bare word in upper case, where it is of ASCII letters; a quoted name without its quotes; a sign as it is. */
  readonly text: string;
}

export interface Reading {
  readonly tokens: readonly Token[];
  /** Why the text could not be read to its end. */
  readonly unread?: string;
}

const BLANK = /[ \t\n\r\f]+/y;
/** A letter past ASCII counts only where it is one: a blank of another alphabet could be a blank to the server too. */
const WORD = /[A-Za-z_\p{L}][\w$\p{L}\p{M}\p{N}]*/uy;
const NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const SIGNS: ReadonlySet<string> = new Set("()[],;:.+-*/%<>=~!@#^&|?");
const ASCII = /^[\w$]+$/;

const TWO_WAYS_QUOTE =
  "This statement holds a backslash before a quote, which Redshift can read in two ways. Write CHR(39) for the quote.";
const TWO_WAYS_COMMENT =
  "This statement holds a comment that can be read in two ways: one inside another, or one with a carriage return.";
const UNENDED = "This statement holds a quote or a comment that does not end.";

/** Where the text in `quote` that begins at `from` ends, just behind its last quote, or why that cannot be told. */
function endOfQuoted(text: string, from: number, quote: string): number | string {
  let at = from;
  for (;;) {
    const end = text.indexOf(quote, at);
    if (end === -1) return UNENDED;
    let run = end;
    while (run > at && text[run - 1] === "\\") run -= 1;
    if ((end - run) % 2 === 1) return TWO_WAYS_QUOTE;
    if (text[end + 1] !== quote) return end + 1;
    at = end + 2;
  }
}

/** The same for a comment that begins at `from`. */
function endOfComment(text: string, from: number): number | string {
  if (text.startsWith("--", from)) {
    const breaks = /[\r\n]/g;
    breaks.lastIndex = from;
    const end = breaks.exec(text)?.index;
    if (end === undefined) return text.length;
    return text[end] === "\r" && text[end + 1] !== "\n" ? TWO_WAYS_COMMENT : end;
  }
  const end = text.indexOf("*/", from + 2);
  if (end === -1) return UNENDED;
  const inner = text.indexOf("/*", from + 2);
  return inner !== -1 && inner < end ? TWO_WAYS_COMMENT : end + 2;
}

export function readTokens(text: string): Reading {
  const tokens: Token[] = [];
  let at = 0;
  const match = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    return pattern.exec(text)?.[0];
  };
  while (at < text.length) {
    const first = text[at] as string;
    const blank = match(BLANK);
    if (blank !== undefined) {
      at += blank.length;
      continue;
    }
    if (first === "'" || first === '"') {
      const end = endOfQuoted(text, at + 1, first);
      if (typeof end === "string") return { tokens, unread: end };
      const inner = text.slice(at + 1, end - 1);
      tokens.push(first === "'" ? { kind: "string", text: "" } : { kind: "quoted", text: inner.replaceAll('""', '"') });
      at = end;
      continue;
    }
    if (text.startsWith("--", at) || text.startsWith("/*", at)) {
      const end = endOfComment(text, at);
      if (typeof end === "string") return { tokens, unread: end };
      at = end;
      continue;
    }
    const word = match(WORD);
    const number = word === undefined ? match(NUMBER) : undefined;
    const found = word ?? number ?? (text.startsWith("::", at) ? "::" : first);
    if (word !== undefined) tokens.push({ kind: "word", text: ASCII.test(word) ? word.toUpperCase() : word });
    else if (number !== undefined) tokens.push({ kind: "number", text: number });
    else if (SIGNS.has(first)) tokens.push({ kind: "sign", text: found });
    else return { tokens, unread: "This statement holds a character that no read needs, outside a string and a name." };
    at += found.length;
  }
  return { tokens };
}

/** The first word of a statement, behind any opening brackets; undefined where it does not begin with a word. */
export function firstWord({ tokens }: Reading): string | undefined {
  const first = tokens.find(({ kind, text }) => kind !== "sign" || text !== "(");
  return first?.kind === "word" ? first.text : undefined;
}

/** For each token whether it stands where any word is a name: behind a dot, or behind the AS before a name. */
export function labels(tokens: readonly Token[]): readonly boolean[] {
  const found: boolean[] = [];
  for (const [index] of tokens.entries()) {
    const before = tokens[index - 1];
    // An AS that is a name itself, as in `t.as`, names nothing behind it.
    const isAs = before?.kind === "word" && before.text === "AS" && found[index - 1] === false;
    found.push(isAs || (before?.kind === "sign" && before.text === "."));
  }
  return found;
}

/** Whether a bare INTO stands in it, with which a query makes a table. */
export function holdsInto({ tokens }: Reading): boolean {
  const named = labels(tokens);
  return tokens.some(({ kind, text }, index) => kind === "word" && text === "INTO" && named[index] === false);
}
