/**
 * The text of a statement as IoTDB reads it: one walk over its code, under the grammar the manifest states for the
 * model, and the checks every connection makes before anything is sent.
 *
 * The two models read a text differently. The tree model writes a name in backticks and text in either other quote, and
 * has no comments; the table model writes a name in double quotes, and its keywords take two letters outside ASCII for
 * the ones they are the small or the large form of. A bracket and a dollar are never quotes.
 */
import type { GrammarFacts } from "@libredb/provider-sdk/manifest";
import { grammarFromFacts, readSqlSpan } from "@libredb/provider-sdk/sql";
import manifest from "../libredb-provider.json" with { type: "json" };
import type { Dialect } from "./connection-options";

export type Token =
  | { readonly kind: "word"; readonly text: string }
  /** A quoted name, its text without the quotes. */
  | { readonly kind: "name"; readonly text: string }
  | { readonly kind: "literal" }
  | { readonly kind: "sign"; readonly text: string }
  | { readonly kind: "semicolon"; readonly at: number }
  | { readonly kind: "comment"; readonly at: number; readonly end: number }
  /** A quote or a comment that has no end; nothing stands behind it. */
  | { readonly kind: "open"; readonly text: string };

const grammarOf = (typeId: string) =>
  grammarFromFacts(manifest.engines.find(({ id }) => id === typeId)!.sqlText.grammar as GrammarFacts);

/** A day of whole numbers as `whole` writes them, with a time and a zone behind it or without. Both models have it. */
const dayOf = (whole: string): string => {
  const day = ["-", "/", "\\."].map((sign) => `${sign}${whole}${sign}${whole}`).join("|");
  const time = `${whole}:${whole}:${whole}(?:\\.${whole})?(?:[+-]${whole}:${whole})?`;
  return `${whole}(?:${day})(?:(?:[Tt]|[ \\t\\r\\n\\v]+)${time})?`;
};
/** The digits of a number of the table model, and a whole one of any base. */
const DIGITS = "\\d(?:_?\\d)*";
const WHOLE = `(?:0[Xx](?:_?[0-9A-Fa-f])+|0[Oo](?:_?[0-7])+|0[Bb](?:_?[01])+|${DIGITS})`;

/**
 * How each model writes a word and a number. The server takes the longer of the two and needs no space behind a number,
 * so `1e+5into` is a number and INTO; a name of the tree model may start with digits, and `1e5into` is one.
 */
const MODELS = Object.freeze({
  tree: {
    grammar: grammarOf("iotdb"),
    nameQuote: "`",
    word: /[A-Za-z0-9_:@#${}\u2e80-\u9fff]+/y,
    number: new RegExp(`${dayOf("\\d+")}|\\d+[Ee][+-]?\\d+`, "y"),
  },
  table: {
    grammar: grammarOf("iotdbtable"),
    nameQuote: '"',
    word: /[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*/y,
    number: new RegExp(
      [
        dayOf(WHOLE),
        "(?:\\d+(?:\\.\\d*)?|\\.\\d+)[Ee][+-]?\\d+",
        `${DIGITS}\\.(?:${DIGITS})?`,
        `\\.${DIGITS}`,
        WHOLE,
      ].join("|"),
      "y",
    ),
  },
});

/** What `pattern` finds at `at`, or no text. */
function foundAt(pattern: RegExp, text: string, at: number): string {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? "";
}

const MAX_STATEMENT_BYTES = 1_048_576;

export const NO_STATEMENT = "The editor holds no statement. Nothing was sent.";
const SECOND = "IoTDB runs one statement at a time. Run them one by one. Nothing was sent.";
const TWO_MINUSES =
  "In the tree model -- is two minus signs, and the editor reads it as a comment. Put a space behind it for a comment, or between the two signs. Nothing was sent.";
const OTHER_MODEL = "The connection type decides the model. Use a connection of the other type. Nothing was sent.";
/** The first words of the table model whose effect ends with the session. */
const OF_A_SESSION: ReadonlySet<string> = new Set(["USE", "PREPARE", "EXECUTE", "DEALLOCATE"]);

export function isSign(token: Token | undefined, ...signs: readonly string[]): boolean {
  return token?.kind === "sign" && signs.includes(token.text);
}

/** A word in capitals, or undefined for any other token. */
export function wordOf(token: Token | undefined): string | undefined {
  return token?.kind === "word" ? token.text.toUpperCase() : undefined;
}

const LITERAL: Token = Object.freeze({ kind: "literal" });
/** One token for each sign of ASCII, so a text of nothing else costs no object a character. */
const SIGN_TOKENS: readonly Token[] = Array.from({ length: 128 }, (_, code) =>
  Object.freeze({ kind: "sign", text: String.fromCharCode(code) }),
);

/** The code and the comments of `text`, one token at a time; space is left out. */
export function* tokensOf(text: string, dialect: Dialect): Generator<Token> {
  const { grammar, nameQuote, word: words, number: numbers } = MODELS[dialect];
  for (let at = 0; at < text.length;) {
    const start = at;
    const span = text[at] === "[" || text[at] === "$" ? null : readSqlSpan(text, at, grammar);
    if (span !== null) {
      at = span.end;
      if (!span.terminated) yield { kind: "open", text: text.slice(start, start + (text[start] === "/" ? 2 : 1)) };
      else if (text[start] === nameQuote) {
        yield { kind: "name", text: text.slice(start + 1, at - 1).replaceAll(nameQuote.repeat(2), nameQuote) };
      } else if (span.kind === "string" || span.kind === "quoted-identifier") yield LITERAL;
      else if (span.kind !== "whitespace") yield { kind: "comment", at: start, end: at };
      continue;
    }
    const [word, number] = [foundAt(words, text, at), foundAt(numbers, text, at)];
    const longer = number.length > word.length ? number : word;
    at += longer.length || 1;
    if (longer !== "") yield { kind: "word", text: longer };
    else if (text[start] === ";") yield { kind: "semicolon", at: start };
    else yield SIGN_TOKENS[text.charCodeAt(start)] ?? { kind: "sign", text: text[start]! };
  }
}

/** Why no connection sends the statement whose first two words these are, or undefined where it may be sent. */
function refusalOf(dialect: Dialect, [first = "", second]: readonly string[]): string | undefined {
  if (first === "SET" && second === "SQL_DIALECT") return OTHER_MODEL;
  if (dialect === "tree" || !OF_A_SESSION.has(first)) return undefined;
  const instead = first === "USE" ? " Write database.table, or set Database in the connection." : "";
  return `Each run has a session of its own, so ${first} would not hold for the next one.${instead} Nothing was sent.`;
}

/**
 * The text that is sent for what the editor holds, or why none is. A semicolon at the end, which one model refuses, and
 * the comments of the tree model, which has none, are blanked out and not cut: a place the server names still fits.
 */
export function readStatement(
  text: string,
  dialect: Dialect,
): { readonly sent: string } | { readonly refusal: string } {
  if (text.trim() === "") return { refusal: NO_STATEMENT };
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_STATEMENT_BYTES) {
    return {
      refusal: `This statement has ${bytes.toLocaleString("en-US")} bytes, and this package sends ${MAX_STATEMENT_BYTES.toLocaleString("en-US")} at the most. Nothing was sent.`,
    };
  }
  const words: string[] = [];
  const pieces: string[] = [];
  let kept = 0;
  let ended = false;
  let read = 0;
  const blank = (from: number, to: number): void => {
    pieces.push(text.slice(kept, from), text.slice(from, to).replaceAll(/[^\r\n]/g, " "));
    kept = to;
  };
  for (const token of tokensOf(text, dialect)) {
    if (token.kind === "comment") {
      if (dialect === "table") continue;
      if (/^--\S/.test(text.slice(token.at, token.at + 3))) return { refusal: TWO_MINUSES };
      blank(token.at, token.end);
      continue;
    }
    if (token.kind === "semicolon") {
      ended = true;
      blank(token.at, token.at + 1);
      continue;
    }
    if (ended) return { refusal: SECOND };
    if (read < 2) words.push(token.kind === "word" ? token.text.toUpperCase() : "");
    read += 1;
  }
  if (read === 0) return { refusal: NO_STATEMENT };
  const refusal = refusalOf(dialect, words);
  return refusal === undefined ? { sent: `${pieces.join("")}${text.slice(kept)}` } : { refusal };
}
