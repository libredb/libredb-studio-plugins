/**
 * How the package reads a statement: as Trino does, which Athena's queries follow (measured on Trino 440 and 476,
 * nothing on Athena). A backslash and a `#` are characters like any other, a block comment does not nest, and a `--`
 * comment ends at a carriage return as well as at a line feed. The manifest leaves the backslash open for Studio's
 * readers, since Athena reads DDL by another grammar.
 */
import { readSqlSpan, type SqlSpan, type SqlSpanGrammar } from "@libredb/provider-sdk/sql";

export const READING: SqlSpanGrammar = Object.freeze({
  hash: "code",
  bracket: "subscript",
  blockComment: "flat",
  alternateQuoting: false,
  doubleSlashComment: false,
  backslashAlwaysEscapes: false,
  tripleQuotedStrings: false,
  backtickBackslashEscapes: false,
  dollarTags: false,
  doubleQuoteBackslashEscapes: false,
  singleQuoteBackslashEscapes: false,
  rawStrings: false,
  hintsAreCode: false,
  lineCommentBackslashContinues: false,
  lineCommentEndsAtCarriageReturn: true,
});

/** The same text for a reader that takes a backslash in quotes for an escape, as Hive's does, which Athena's DDL follows. */
export const ESCAPED_READING: SqlSpanGrammar = Object.freeze({
  ...READING,
  doubleQuoteBackslashEscapes: true,
  singleQuoteBackslashEscapes: true,
});

/** Whether the two readings can differ over `text`: they do over a backslash alone. */
export function hasTwoReadings(text: string): boolean {
  return text.includes("\\");
}

/** The span at `at`; what stands in brackets is code, and read as a span it would be read again at each bracket. */
export function spanAt(text: string, at: number, reading: SqlSpanGrammar): SqlSpan | null {
  return text[at] === "[" ? null : readSqlSpan(text, at, reading);
}

/** Whether a span is nothing but room between two words. */
export function isTrivia({ kind }: SqlSpan): boolean {
  return kind === "whitespace" || kind === "line-comment" || kind === "block-comment";
}

/**
 * Whether the span at `at` is a quote the text ends in. The SDK's reader of escapes gives up at a backslash before a
 * line feed and calls that quote open as well, so with one of those the quote's end is not known.
 */
export function isOpenQuote(text: string, at: number, { kind, terminated }: SqlSpan): boolean {
  return !terminated && (kind === "string" || kind === "quoted-identifier") && !text.includes("\\\n", at);
}

/** Where the `;` that ends `text` stands, "none", or "open" where the text ends inside a quote. */
function endOf(text: string, reading: SqlSpanGrammar): number | "none" | "open" {
  let end: number | "none" = "none";
  for (let at = 0; at < text.length;) {
    const span = spanAt(text, at, reading);
    if (span !== null) {
      if (!span.terminated) return isOpenQuote(text, at, span) ? "open" : "none";
      if (!isTrivia(span)) end = "none";
      at = span.end;
      continue;
    }
    end = text[at] === ";" ? at : "none";
    at += 1;
  }
  return end;
}

/**
 * The statement without a `;` that ends it, since Trino refuses one and AWS's own examples hold one. A `;` with code
 * behind it stays for the server to refuse, and so does one in a text whose end this reader does not see. A `;` that
 * stands in a quote for the other reading stays too, unless that reading never finds the quote's end.
 */
export function withoutTerminator(text: string): string {
  const end = endOf(text, READING);
  if (typeof end === "string") return text;
  if (hasTwoReadings(text)) {
    const other = endOf(text, ESCAPED_READING);
    if (other !== "open" && other !== end) return text;
  }
  return `${text.slice(0, end)}${text.slice(end + 1)}`.trimEnd();
}
