/**
 * The text of a statement as Exasol reads it: one walk over its code, under the grammar the manifest states, and the
 * checks every connection makes before anything is sent.
 *
 * A word starts with a letter and a number ends where the server ends it, so `1INTO` is a number and the word INTO. A
 * name in brackets ends at the first closing one. White space is that of ASCII; any other sign that is drawn as space
 * comes out as a sign, since the server takes some of them as space and not others.
 */
import type { GrammarFacts } from "@libredb/provider-sdk/manifest";
import { grammarFromFacts, readSqlSpan } from "@libredb/provider-sdk/sql";
import manifest from "../libredb-provider.json" with { type: "json" };

export type Token =
  | { readonly kind: "word"; readonly text: string }
  /** A name in quotes or brackets, its text without them. */
  | { readonly kind: "name"; readonly text: string }
  | { readonly kind: "literal" }
  | { readonly kind: "number" }
  | { readonly kind: "sign"; readonly text: string }
  /** A quote, a bracket or a comment that has no end; nothing stands behind it. */
  | { readonly kind: "open"; readonly text: string };

const GRAMMAR = grammarFromFacts(manifest.engines[0]!.sqlText.grammar as GrammarFacts);
const WORD = /[\p{L}\p{Nl}][\p{L}\p{Nl}\p{M}\p{Nd}_]*/uy;
const NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const SPACE = /[ \t\r\n]+/y;
const MAX_STATEMENT_BYTES = 4_194_304;

export const NO_STATEMENT = "The editor holds no statement. Nothing was sent.";
const NUL = "This statement holds a NUL character, which no statement of Exasol does. Nothing was sent.";
const ALREADY_COMMITTED =
  "Each statement is committed as it ends, so there is nothing to commit or roll back. Nothing was sent.";
const NOT_KEPT = "Each run has a session of its own, so this would not hold for the next one.";
const SCHEMA_NOT_KEPT = `${NOT_KEPT} Set Schema in the connection. Nothing was sent.`;
const SESSION_NOT_KEPT = `${NOT_KEPT} Nothing was sent.`;

/** The statements that change the session alone, which ends behind each run, by their first words. */
const REFUSED: readonly (readonly [words: string, sentence: string])[] = [
  ["COMMIT", ALREADY_COMMITTED],
  ["ROLLBACK", ALREADY_COMMITTED],
  ["OPEN SCHEMA", SCHEMA_NOT_KEPT],
  ["CLOSE SCHEMA", SCHEMA_NOT_KEPT],
  ["ALTER SESSION", SESSION_NOT_KEPT],
  ["IMPERSONATE", SESSION_NOT_KEPT],
];

const LITERAL: Token = Object.freeze({ kind: "literal" });
const NUMBER_TOKEN: Token = Object.freeze({ kind: "number" });
/** One token for each sign of ASCII, so a text of nothing else costs no object a character. */
const SIGN_TOKENS: readonly Token[] = Array.from({ length: 128 }, (_, code) =>
  Object.freeze({ kind: "sign", text: String.fromCharCode(code) }),
);

/** The place behind what `pattern` matches at `at`, or `at` itself. */
function behind(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : at;
}

/** The token a quote opens at `at`, undefined for a comment, with the place behind it; undefined for any other text. */
function spanAt(text: string, at: number): { readonly token: Token | undefined; readonly end: number } | undefined {
  if (text[at] === "[") {
    const end = text.indexOf("]", at) + 1;
    if (end === 0) return { token: { kind: "open", text: "[" }, end: text.length };
    return { token: { kind: "name", text: text.slice(at + 1, end - 1) }, end };
  }
  const span = readSqlSpan(text, at, GRAMMAR);
  if (span === null || span.kind === "whitespace") return undefined;
  const { end, terminated } = span;
  if (!terminated) return { token: { kind: "open", text: text[at] === "/" ? "/*" : text[at]! }, end };
  if (text[at] === "'") return { token: LITERAL, end };
  if (text[at] === '"')
    return { token: { kind: "name", text: text.slice(at + 1, end - 1).replaceAll('""', '"') }, end };
  return { token: undefined, end };
}

/** A token and where it starts and ends in the text. */
export interface PlacedToken {
  readonly token: Token;
  readonly start: number;
  readonly end: number;
}

/** The code of `text` with its places, one token at a time; space and comments are left out. */
export function* placedTokensOf(text: string): Generator<PlacedToken> {
  let at = behind(SPACE, text, 0);
  while (at < text.length) {
    const start = at;
    const span = spanAt(text, at);
    let token: Token | undefined;
    if (span !== undefined) {
      ({ token, end: at } = span);
    } else if ((at = behind(NUMBER, text, start)) > start) token = NUMBER_TOKEN;
    else if ((at = behind(WORD, text, start)) > start) token = { kind: "word", text: text.slice(start, at) };
    else {
      const sign = String.fromCodePoint(text.codePointAt(start)!);
      at = start + sign.length;
      token = SIGN_TOKENS[text.charCodeAt(start)] ?? { kind: "sign", text: sign };
    }
    if (token !== undefined) yield { token, start, end: at };
    at = behind(SPACE, text, at);
  }
}

export function* tokensOf(text: string): Generator<Token> {
  for (const { token } of placedTokensOf(text)) yield token;
}

/** A word in capitals, as the server compares it. */
export function wordOf(token: Token | undefined): string | undefined {
  if (token?.kind !== "word") return undefined;
  const { text } = token;
  const capitals = text.toUpperCase();
  if (capitals.length === text.length) return capitals;
  // The server leaves a letter that would become two as it is, so FLOOR with the ligature of FL is another name to it.
  const capitalOf = (letter: string): string => {
    const capital = letter.toUpperCase();
    return capital.length === letter.length ? capital : letter;
  };
  return Array.from(text, capitalOf).join("");
}

/** What a statement leaves behind when it does not end well, which is told by its sort. */
export type Sort = "statement" | "script" | "import" | "export" | "upkeep";

/** The sort of `text`: an IMPORT may also stand inside another statement. */
export function sortOf(text: string): Sort {
  let isFirst = true;
  for (const token of tokensOf(text)) {
    const word = wordOf(token);
    if (isFirst && word === "EXECUTE") return "script";
    if (isFirst && word === "EXPORT") return "export";
    if (isFirst && (word === "RECOMPRESS" || word === "REORGANIZE")) return "upkeep";
    if (word === "IMPORT") return "import";
    isFirst = false;
  }
  return "statement";
}

/** Why no connection sends `text`, or undefined where it may be sent. */
export function checkText(text: string): string | undefined {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_STATEMENT_BYTES) {
    return `This statement has ${bytes.toLocaleString("en-US")} bytes, and this package sends ${MAX_STATEMENT_BYTES.toLocaleString("en-US")} at the most. Nothing was sent.`;
  }
  if (text.includes("\0")) return NUL;
  const words: string[] = [];
  for (const token of tokensOf(text)) {
    words.push(wordOf(token) ?? "");
    if (words.length === 2) break;
  }
  if (words.length === 0) return NO_STATEMENT;
  const start = `${words.join(" ")} `;
  return REFUSED.find(([refused]) => start.startsWith(`${refused} `))?.[1];
}
