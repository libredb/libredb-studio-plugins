/**
 * What the text of a statement says of its end: whether it only reads, so that it may be ended on the cluster once
 * nobody wants more of its rows (`provider.ts`).
 *
 * The rule is positive, since a statement ended there stops where it stands: what is not known to only read is read to
 * its end. A table function is not known to: a pass-through one hands its text to a catalog's source, and what runs
 * there may write whatever the function is called. One limit stays, since the text does not tell it: a view may call
 * such a function.
 */
import { hasLoneCarriageReturnInLineComment, readSqlSpan, readSqlWord } from "@libredb/provider-sdk/sql";
import { TRINO_SQL_GRAMMAR } from "./grammar";

/** The first words of a query, and of the statements that list or describe. */
const READING_WORDS: readonly string[] = ["SELECT", "WITH", "TABLE", "VALUES", "SHOW", "DESCRIBE", "DESC"];

/**
 * Whether `statement` begins as one that only reads does, comments and opening parentheses aside, and calls no table
 * function, which Trino has only as `TABLE(...)`. The words are those of its code: one in a string, a comment or a
 * quoted name is none.
 *
 * A text that Trino reads otherwise than the SDK's readers do is not known to only read: a `--` comment ends at a
 * carriage return there, and `$$` opens no string.
 */
export function onlyReads(statement: string): boolean {
  if (hasLoneCarriageReturnInLineComment(statement, TRINO_SQL_GRAMMAR)) return false;
  let begun = false;
  /** Whether the last word was `TABLE`, with nothing but comments since. */
  let afterTable = false;
  for (let at = 0; at < statement.length;) {
    const span = readSqlSpan(statement, at, TRINO_SQL_GRAMMAR);
    if (span !== null && span.kind !== "subscript") {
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
