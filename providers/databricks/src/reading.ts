/**
 * How the package reads a statement: as Spark does, whose SQL Databricks' is. A backslash escapes in quotes but for
 * those behind an `r`, a block comment nests, and a `--` comment goes on behind a backslash at its line's end. The
 * documents do not state the last one, so a read-only connection refuses what a reader without it would take apart
 * (read-only.ts).
 */
import { readSqlSpan, readSqlWord, type SqlSpan, type SqlSpanGrammar } from "@libredb/provider-sdk/sql";

export const READING: SqlSpanGrammar = Object.freeze({
  hash: "code",
  bracket: "subscript",
  blockComment: "nesting",
  alternateQuoting: false,
  doubleSlashComment: false,
  backslashAlwaysEscapes: true,
  tripleQuotedStrings: false,
  backtickBackslashEscapes: false,
  dollarTags: true,
  doubleQuoteBackslashEscapes: true,
  singleQuoteBackslashEscapes: true,
  rawStrings: true,
  hintsAreCode: false,
  lineCommentBackslashContinues: true,
  lineCommentEndsAtCarriageReturn: true,
});

/** The span at `at`; what stands in brackets is code, and read as a span it would be read again at each bracket. */
export function spanAt(text: string, at: number): SqlSpan | null {
  return text[at] === "[" ? null : readSqlSpan(text, at, READING);
}

/** Whether a span is nothing but room between two words. */
export function isTrivia({ kind }: SqlSpan): boolean {
  return kind === "whitespace" || kind === "line-comment" || kind === "block-comment";
}

/** The statement without a `;` that ends it. One with code behind it stays, for the server or the check to refuse. */
export function withoutTerminator(text: string): string {
  let end: number | undefined;
  for (let at = 0; at < text.length;) {
    const span = spanAt(text, at);
    if (span !== null) {
      if (!span.terminated) return text;
      if (!isTrivia(span)) end = undefined;
      at = span.end;
      continue;
    }
    end = text[at] === ";" ? at : undefined;
    at += 1;
  }
  return end === undefined ? text : `${text.slice(0, end)}${text.slice(end + 1)}`.trimEnd();
}

/** The words of `text` that stand outside quotes and comments, in upper case, with each sign between them as itself. */
export function* codeOf(text: string): Generator<string> {
  for (let at = 0; at < text.length;) {
    const span = spanAt(text, at);
    if (span !== null) {
      // A quote is no word, and a word beside it does not stand beside the one behind it.
      if (!isTrivia(span)) yield "'";
      at = span.end;
      continue;
    }
    const word = readSqlWord(text, at);
    yield word === null ? (text[at] as string) : word.text;
    at = word === null ? at + 1 : word.end;
  }
}
