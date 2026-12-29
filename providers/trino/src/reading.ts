/**
 * What the text of a statement says of its end: whether it only reads, so that it may be ended on the cluster once
 * nobody wants more of its rows (`provider.ts`).
 *
 * The rule is positive, since a statement ended there stops where it stands: what is not known to only read is read to
 * its end. A table function is not known to: a pass-through one hands its text to a catalog's source, and what runs
 * there may write whatever the function is called. One limit stays, since the text does not tell it: a view may call
 * such a function.
 */
import { readSqlSpan, readSqlWord, type SqlGrammar } from "@libredb/provider-sdk/sql";
import { TRINO_SQL_GRAMMAR } from "./grammar";

/**
 * Trino's own reading of what the package's grammar leaves open or states for Studio's readers: a backslash is a
 * character like any other, and a `--` comment ends at a carriage return as well as at a line feed (measured on 476).
 */
export const TRINO_READING: SqlGrammar = {
  ...TRINO_SQL_GRAMMAR,
  singleQuoteBackslashEscapes: false,
  doubleQuoteBackslashEscapes: false,
  lineCommentEndsAtCarriageReturn: true,
};

/** The first words of a query, and of the statements that list or describe. */
const READING_WORDS: readonly string[] = ["SELECT", "WITH", "TABLE", "VALUES", "SHOW", "DESCRIBE", "DESC"];

/**
 * Whether `statement` begins as one that only reads does, comments and opening parentheses aside, and calls no table
 * function, which Trino has only as `TABLE(...)`. The words are those of its code: one in a string, a comment or a
 * quoted name is none.
 *
 * A text with what the SDK's readers take for a dollar-quoted string is not known to only read, since Trino may read it
 * otherwise.
 */
export function onlyReads(statement: string): boolean {
  let begun = false;
  /** Whether the last word was `TABLE`, with nothing but comments since. */
  let afterTable = false;
  for (let at = 0; at < statement.length;) {
    // What stands in brackets is code, and read as a span it would be read again at each bracket in it.
    const span = statement[at] === "[" ? null : readSqlSpan(statement, at, TRINO_READING);
    if (span !== null) {
      const isTrivia = ["whitespace", "line-comment", "block-comment"].includes(span.kind);
      if (!span.terminated || span.kind === "dollar-string" || (!isTrivia && !begun)) return false;
      if (!isTrivia) afterTable = false;
      at = span.end;
      continue;
    }
    if (statement[at] === "(" && afterTable) return false;
    const word = readSqlWord(statement, at);
    if (!begun && statement[at] !== "(") {
      if (!READING_WORDS.includes(word?.text ?? "")) return false;
      begun = true;
    }
    afterTable = word?.text === "TABLE";
    at = word?.end ?? at + 1;
  }
  return begun;
}

/**
 * Whether the code of `statement` holds the word `word`, given in upper case: one in a string, a comment or a quoted
 * name is none.
 */
export function namesWord(statement: string, word: string): boolean {
  for (let at = 0; at < statement.length;) {
    // As above: what stands in brackets is code.
    const span = statement[at] === "[" ? null : readSqlSpan(statement, at, TRINO_READING);
    if (span !== null) {
      at = span.end;
      continue;
    }
    const read = readSqlWord(statement, at);
    if (read?.text === word) return true;
    at = read?.end ?? at + 1;
  }
  return false;
}
