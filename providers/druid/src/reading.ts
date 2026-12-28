/**
 * What the text of a statement says of its end: whether it only reads, so that it may be ended on the cluster once
 * nobody wants more of its rows (`provider.ts`).
 */
import { readSqlSpan, readSqlWord } from "@libredb/provider-sdk/sql";
import { DRUID_SQL_GRAMMAR } from "./agent-boundary";

/** The first words of a query, and of the EXPLAIN that plans a statement and runs nothing. */
const READING_WORDS: readonly string[] = ["SELECT", "WITH", "VALUES", "TABLE", "EXPLAIN"];

/**
 * Whether `statement` only reads, by its first word, comments and opening parentheses aside.
 *
 * The rule is positive, since a statement that only reads is ended where it stands: any other is read to its end. A SET
 * is one of those, because what follows it may run on another engine and under another query id.
 *
 * No first word above begins a write on 37.0.0 (measured on the Broker): its parser takes no INSERT after a WITH list
 * and refuses a REPLACE there ("Non-query expression encountered in illegal context"), both before any engine is asked,
 * and of several statements in one text all but the last must be a SET.
 */
export function onlyReads(statement: string): boolean {
  let at = 0;
  for (;;) {
    const span = readSqlSpan(statement, at, DRUID_SQL_GRAMMAR);
    if (span !== null && ["whitespace", "line-comment", "block-comment"].includes(span.kind)) at = span.end;
    else if (statement[at] === "(") at += 1;
    else return READING_WORDS.includes(readSqlWord(statement, at)?.text ?? "");
  }
}
