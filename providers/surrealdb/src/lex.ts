/**
 * SurrealQL's text as tokens, for the check of a read-only connection, the confirmation and a leading USE.
 *
 * What the check reads has to be what the server reads, so a text that a server of one version or another may take
 * apart in another way is refused here and not guessed at: a name, a text or a comment without its end, a line comment
 * with a line end some versions take as one, and a slash that may begin a regular expression with a quote or a comment
 * in it. The walk goes forward once and looks ahead only through positions it keeps, so its time grows with the text.
 */

export type TokenKind = "word" | "quoted" | "param" | "number" | "string" | "op";

export interface Token {
  readonly kind: TokenKind;
  /** Its characters in the text, the end behind the last one. */
  readonly start: number;
  readonly end: number;
}

/** What the walk could not find the end of. */
export type Unclear = "a text" | "a comment" | "a name" | "a regular expression";

export interface Lexed {
  /** The tokens up to the end, or up to the place that is unclear. */
  readonly tokens: readonly Token[];
  readonly unclear?: Unclear;
}

const SPACE = /[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/;
const WORD_START = /[A-Za-z_]/;
const WORD = /[A-Za-z0-9_]*/y;
const NUMBER = /(?:[A-Za-z0-9_\u00b5]|\.(?=[0-9]))*/y;
/** The letters that make the quote behind them a value of another kind. */
const PREFIXES = new Set(["r", "u", "d", "b", "f", "s", "pd", "pt", "ts", "ivl"]);
/** The line ends of a comment that not every version takes as one. */
const DOUBTFUL_LINE_END = /\r(?!\n)|[\u0085\u2028\u2029]/g;
/** What would hide or show the text behind it, were it inside a regular expression. */
const AWKWARD = /['"`\u27e8\u27e9#]|--|\/[*/]/g;
const CLOSING_SLASH = /(?<!\\)\//g;

/** Finds the first match at or behind a place that only grows, so that no part of the text is searched twice. */
function ahead(text: string, pattern: RegExp): (from: number) => number {
  let found = -1;
  return (from) => {
    if (found < from) {
      pattern.lastIndex = from;
      found = pattern.exec(text)?.index ?? Number.POSITIVE_INFINITY;
    }
    return found;
  };
}

/** The place behind the closing `quote` of what begins before `from`, or nothing where it has none. */
function behindQuote(text: string, from: number, quote: string): number | undefined {
  for (let at = from; at < text.length; at += 1) {
    const each = text[at];
    if (each === "\\") at += 1;
    else if (each === quote) return at + 1;
  }
  return undefined;
}

function behind(text: string, from: number, pattern: RegExp): number {
  pattern.lastIndex = from;
  pattern.test(text);
  return pattern.lastIndex;
}

export function lex(text: string): Lexed {
  const tokens: Token[] = [];
  const nextDoubtful = ahead(text, DOUBTFUL_LINE_END);
  const nextAwkward = ahead(text, AWKWARD);
  const nextClosing = ahead(text, CLOSING_SLASH);
  const lastSlash = text.lastIndexOf("/");
  const push = (kind: TokenKind, start: number, end: number): number => {
    tokens.push({ kind, start, end });
    return end;
  };
  /** Where a quoted name whose opening stands at `at` ends, or nothing where none stands there or it does not end. */
  const nameEnd = (at: number) => behindQuote(text, at + 1, text[at] === "`" ? "`" : "\u27e9");
  const opensName = (at: number): boolean => text[at] === "`" || text[at] === "\u27e8";
  let at = 0;
  while (at < text.length) {
    const start = at;
    const each = text[at] as string;
    const next = text[at + 1];
    if (SPACE.test(each)) at += 1;
    else if (each === "#" || (each === "-" && next === "-") || (each === "/" && next === "/")) {
      const lineEnd = text.indexOf("\n", at);
      at = lineEnd === -1 ? text.length : lineEnd;
      if (nextDoubtful(start) < at) return { tokens, unclear: "a comment" };
    } else if (each === "/" && next === "*") {
      const close = text.indexOf("*/", at + 2);
      if (close === -1) return { tokens, unclear: "a comment" };
      at = close + 2;
    } else if (each === "/") {
      // A slash behind a backslash may or may not end the expression, so the farthest end it can have is taken.
      const end = Math.min(nextClosing(at + 1), lastSlash);
      if (end > at && nextAwkward(at + 1) <= end) return { tokens, unclear: "a regular expression" };
      at = push("op", start, at + 1);
    } else if (each === "'" || each === '"') {
      const end = behindQuote(text, at + 1, each);
      if (end === undefined) return { tokens, unclear: "a text" };
      at = push("string", start, end);
    } else if (opensName(at) || (each === "$" && opensName(at + 1))) {
      const end = nameEnd(each === "$" ? at + 1 : at);
      if (end === undefined) return { tokens, unclear: "a name" };
      at = push(each === "$" ? "param" : "quoted", start, end);
    } else if (each === "$" && /[A-Za-z0-9_]/.test(next ?? "")) at = push("param", start, behind(text, at + 1, WORD));
    else if (WORD_START.test(each)) {
      const end = behind(text, at, WORD);
      const quote = text[end];
      if ((quote === "'" || quote === '"') && PREFIXES.has(text.slice(at, end))) {
        const close = behindQuote(text, end + 1, quote);
        // The server reads the text of a record id as SurrealQL, which is more than a name and a plain key.
        if (close === undefined || (each === "r" && /[({\\]/.test(text.slice(end + 1, close - 1)))) {
          return { tokens, unclear: "a text" };
        }
        at = push("string", start, close);
      } else at = push("word", start, end);
    } else if (/[0-9]/.test(each)) at = push("number", start, behind(text, at, NUMBER));
    else at = push("op", start, each === ":" && next === ":" ? at + 2 : at + 1);
  }
  return { tokens };
}
