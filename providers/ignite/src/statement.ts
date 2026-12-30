/**
 * The text of a statement as Ignite reads it: one walk over its code, and the checks every connection makes before
 * anything is sent.
 *
 * Two engines read statements, and which of them reads this one is for the node to decide. So a text is read here in the
 * way both do, and one they read differently is not sent.
 */
import { spanAt } from "./grammar";

export type Token =
  | { readonly kind: "word"; readonly text: string }
  /** A name in quotes, its text without them. */
  | { readonly kind: "name"; readonly text: string }
  | { readonly kind: "literal" }
  | { readonly kind: "sign"; readonly text: string }
  /** A quote or a comment that has no end, behind which nothing stands, or a number whose end the engines differ on. */
  | { readonly kind: "open"; readonly text: string }
  /** A comment whose end the two engines find at different places. */
  | { readonly kind: "apart"; readonly text: string };

/** A word begins with a letter of ASCII, `_` or any character outside ASCII. */
const WORD = /[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*/y;
/** A number with its fraction and its power, so that no part of it is taken for a word. */
const DIGITS = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
/** One that goes on for one engine alone, which so ends the word behind it elsewhere: 0x1F and 1L. */
const LONGER_DIGITS = /0[xX][0-9a-fA-F]*|\d+[lL]/y;
const MAX_STATEMENT_BYTES = 1_048_576;

export const NO_STATEMENT = "The editor holds no statement. Nothing was sent.";
const SECOND =
  "Send one statement at a time: the server's answer to two is not the same on every version. Nothing was sent.";
const NO_TRANSACTION =
  "Each statement is carried out by itself: Ignite has no SQL transaction for a thin client. Nothing was sent.";
const DRIVERS_ONLY = "Only the JDBC and ODBC drivers can do this. Nothing was sent.";
const NO_VALUES =
  "This package sends no values for parameters. Write the value itself in place of the ?. Nothing was sent.";
/**
 * A character that is drawn as nothing or as a space and is no space of the grammar's. One engine passes over some of
 * them, so a word behind one would hide from every check of the word.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}\u2800](?<![\t\n\r\f ])/u;
const unseen = (sign: string): string =>
  `This text holds the character U+${sign.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")} outside of quotes, which is not seen and which the server may read as a space. Type a space in its place. Nothing was sent.`;
const readDifferently = (what: string, instead = "Write the text in single quotes."): string =>
  `The two engines of Ignite read ${what} differently. ${instead} Nothing was sent.`;

const LITERAL: Token = Object.freeze({ kind: "literal" });
/** One token for each sign of ASCII, so a text of nothing else costs no object a character. */
const SIGN_TOKENS: readonly Token[] = Array.from({ length: 128 }, (_, code) =>
  Object.freeze({ kind: "sign", text: String.fromCharCode(code) }),
);

/**
 * Whether both engines find the end of a comment at the same place. One reads a hint as code of its own, so that a quote
 * or a comment inside of it goes on behind the end the other sees, and takes the last star of three for the first of a
 * comment that goes on.
 */
function endsAlike(comment: string): boolean {
  if (comment === "/***/") return false;
  if (!comment.startsWith("/*+")) return true;
  const code = comment.slice(3, -2).replace(/'[^'"`\\/*]*'|"[^'"`\\/*]*"/g, " ");
  return !/['"`\\/*]|--/.test(code);
}

interface Placed {
  readonly token: Token;
  readonly at: number;
}

/** The code of `text`, one token at a time with its place; white space and comments are left out. */
function* placedTokensOf(text: string): Generator<Placed> {
  for (let at = 0; at < text.length;) {
    const start = at;
    const span = spanAt(text, at);
    if (span !== null) {
      at = span.end;
      const opens = text[start]!;
      if (!span.terminated) {
        yield { token: { kind: "open", text: opens === "/" ? "/*" : opens }, at: start };
      } else if (opens === '"' || opens === "`") {
        const name = text.slice(start + 1, span.end - 1).replaceAll(opens + opens, opens);
        yield { token: { kind: "name", text: name }, at: start };
      } else if (span.kind === "string") yield { token: LITERAL, at: start };
      else if (opens === "/" && !endsAlike(text.slice(start, at)))
        yield { token: { kind: "apart", text: "/*" }, at: start };
      continue;
    }
    const reads = [WORD, LONGER_DIGITS, DIGITS].find((form) => {
      form.lastIndex = at;
      return form.test(text);
    });
    at = reads?.lastIndex ?? at + 1;
    if (reads === WORD) yield { token: { kind: "word", text: text.slice(start, at) }, at: start };
    else if (reads === LONGER_DIGITS) yield { token: { kind: "open", text: text.slice(start, at) }, at: start };
    else yield { token: reads === DIGITS ? LITERAL : SIGN_TOKENS[text.charCodeAt(start)]!, at: start };
  }
}

export function tokensOf(text: string): readonly Token[] {
  return Array.from(placedTokensOf(text), ({ token }) => token);
}

export function isSign(token: Token | undefined, text: string): boolean {
  return token?.kind === "sign" && token.text === text;
}

/** A word as the server compares it: in capitals. */
export function wordOf(token: Token | undefined): string | undefined {
  return token?.kind === "word" ? token.text.toUpperCase() : undefined;
}

/** The place of the first token from `at` on that is no opening bracket. */
export function behindBrackets(tokens: readonly Token[], at: number): number {
  let next = at;
  while (isSign(tokens[next], "(")) next += 1;
  return next;
}

/** The place of the word that says what a statement from `at` on does: behind WITH, that of the statement it serves. */
export function leadOf(tokens: readonly Token[], at = 0): number {
  const first = behindBrackets(tokens, at);
  if (wordOf(tokens[first]) !== "WITH") return first;
  let depth = 0;
  for (let next = first + 1; next < tokens.length; next += 1) {
    if (isSign(tokens[next], "(")) depth += 1;
    else if (isSign(tokens[next], ")")) {
      depth -= 1;
      const lead = behindBrackets(tokens, next + 1);
      if (depth === 0 && tokens[lead]?.kind === "word" && wordOf(tokens[lead]) !== "AS") return lead;
    }
  }
  return tokens.length;
}

/** Why no connection sends a statement of these first two words, or undefined. */
function refusedWords(first: string | undefined, second: string | undefined): string | undefined {
  switch (first) {
    case "BEGIN":
    case "COMMIT":
    case "ROLLBACK":
    case "SAVEPOINT":
      return NO_TRANSACTION;
    case "START":
      return second === "TRANSACTION" ? NO_TRANSACTION : undefined;
    case "COPY":
      return DRIVERS_ONLY;
    case "SET":
      return second === "STREAMING" ? DRIVERS_ONLY : undefined;
    default:
      return undefined;
  }
}

/** A text that may be sent, without the `;` at its end, or why it may not. */
export function checkText(text: string): { readonly sql: string } | { readonly refusal: string } {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_STATEMENT_BYTES) {
    return {
      refusal: `This statement has ${bytes.toLocaleString("en-US")} bytes, more than the ${MAX_STATEMENT_BYTES.toLocaleString("en-US")} this package sends. Nothing was sent.`,
    };
  }
  const words: (string | undefined)[] = [];
  let end: number | undefined;
  let escapes = false;
  for (const { token, at } of placedTokensOf(text)) {
    if (isSign(token, ";")) {
      end ??= at;
      continue;
    }
    if (token.kind === "apart") {
      return {
        refusal: text.startsWith("/*+", at)
          ? readDifferently("this hint", "Write only names, numbers and texts in single quotes into a hint.")
          : readDifferently("/***/", "Write the comment without the third star."),
      };
    }
    const [odd] = token.kind === "word" || token.kind === "sign" ? (UNSEEN.exec(token.text) ?? []) : [];
    if (odd !== undefined) return { refusal: unseen(odd) };
    if (end !== undefined) return { refusal: SECOND };
    if (isSign(token, "?")) return { refusal: NO_VALUES };
    if (isSign(token, "$") && text[at + 1] === "$") return { refusal: readDifferently("$$") };
    // A backslash in such a text is a letter to one engine and hides the quote behind it from the other.
    if (escapes && text[at] === "'" && text.slice(at, spanAt(text, at)?.end).includes("\\")) {
      return { refusal: readDifferently("E'...'") };
    }
    escapes = wordOf(token) === "E" && text[at + 1] === "'";
    if (words.length < 2) words.push(wordOf(token));
  }
  if (words.length === 0) return { refusal: NO_STATEMENT };
  const refusal = refusedWords(words[0], words[1]);
  return refusal === undefined ? { sql: text.slice(0, end) } : { refusal };
}
