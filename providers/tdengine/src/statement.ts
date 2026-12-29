/**
 * The text of a statement as TDengine reads it: one walk over its code, under the grammar the manifest states, and the
 * checks every connection makes before anything is sent.
 *
 * A word is letters of ASCII, digits, `_` and any character outside ASCII, as the server's own reader cuts one. A
 * bracket and a dollar are signs, since the server has no quoting with either.
 */
import type { GrammarFacts } from "@libredb/provider-sdk/manifest";
import { grammarFromFacts, readSqlSpan } from "@libredb/provider-sdk/sql";
import manifest from "../libredb-provider.json" with { type: "json" };

export type Token =
  | { readonly kind: "word"; readonly text: string }
  /** A name in backticks, its text without them. */
  | { readonly kind: "name"; readonly text: string }
  | { readonly kind: "literal" }
  | { readonly kind: "sign"; readonly text: string }
  /** A quote or a comment that has no end; nothing stands behind it. */
  | { readonly kind: "open"; readonly text: string };

const GRAMMAR = grammarFromFacts(manifest.engines[0]!.sqlText.grammar as GrammarFacts);
const WORD = /[A-Za-z0-9_\u0080-\uffff]+/y;
const MAX_STATEMENT_BYTES = 4_194_304;

export const NO_STATEMENT = "The editor holds no statement. Nothing was sent.";
const NUL = "TDengine ends a statement at a NUL character, so the rest would be left out. Nothing was sent.";
const SECOND = "TDengine runs only the first statement of a text. Run them one by one. Nothing was sent.";
const USE =
  "Each run has a session of its own, so USE would not hold for the next one. Write database.table, or set Database in the connection. Nothing was sent.";
/** The settings of a session a user may set by a statement. */
const SESSION_SETTINGS: ReadonlySet<string> = new Set(["TIMEZONE", "FIRST_DAY_OF_WEEK"]);

const LITERAL: Token = Object.freeze({ kind: "literal" });
/** One token for each sign of ASCII, so a text of nothing else costs no object a character. */
const SIGN_TOKENS: readonly Token[] = Array.from({ length: 128 }, (_, code) =>
  Object.freeze({ kind: "sign", text: String.fromCharCode(code) }),
);

/** The code of `text`, one token at a time; space and comments are left out. */
export function* tokensOf(text: string): Generator<Token> {
  for (let at = 0; at < text.length;) {
    const span = text[at] === "[" || text[at] === "$" ? null : readSqlSpan(text, at, GRAMMAR);
    if (span !== null) {
      const start = at;
      at = span.end;
      if (!span.terminated) yield { kind: "open", text: text.slice(start, start + (text[start] === "/" ? 2 : 1)) };
      else if (text[start] === "`") {
        yield { kind: "name", text: text.slice(start + 1, span.end - 1).replaceAll("``", "`") };
      } else if (span.kind === "string" || span.kind === "quoted-identifier") yield LITERAL;
      continue;
    }
    WORD.lastIndex = at;
    const word = WORD.exec(text)?.[0];
    // Every character outside ASCII is a word's, so a sign is one of ASCII.
    if (word === undefined) yield SIGN_TOKENS[text.charCodeAt(at)]!;
    else yield { kind: "word", text: word };
    at = word === undefined ? at + 1 : WORD.lastIndex;
  }
}

/** Why no connection sends `text`, or undefined where it may be sent. */
export function checkText(text: string): string | undefined {
  if (text.trim() === "") return NO_STATEMENT;
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_STATEMENT_BYTES) {
    return `This statement has ${bytes.toLocaleString("en-US")} bytes, and TDengine takes ${MAX_STATEMENT_BYTES.toLocaleString("en-US")}. Nothing was sent.`;
  }
  if (text.includes("\0")) return NUL;
  const words: string[] = [];
  let ended = false;
  let read = 0;
  for (const token of tokensOf(text)) {
    const ends = token.kind === "sign" && token.text === ";";
    if (ended && !ends) return SECOND;
    ended ||= ends;
    if (read < 2) words.push(token.kind === "word" ? token.text.toUpperCase() : "");
    read += 1;
  }
  if (words[0] === "USE") return USE;
  const [first, setting = ""] = words;
  return first === "SET" && SESSION_SETTINGS.has(setting)
    ? `Each run has a session of its own, so SET ${setting} would not hold for the next one. Nothing was sent.`
    : undefined;
}
