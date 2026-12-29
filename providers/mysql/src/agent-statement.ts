/**
 * What an agent's read-only statement begins with.
 *
 * The principal's rights and the read-only transaction (`queryReadOnly` in ./session) say nothing of what every account
 * may do to itself, its own password above all. The forms of that differ by server and one statement can carry another,
 * so this names the statements that are sent and not those that are refused.
 */
import { DEFAULT_SQL_GRAMMAR, readSqlSpan, type SqlGrammar } from "@libredb/provider-sdk/sql";
import { RefusedBeforeSendError } from "./errors";

/** The first words of the statements that read. `ANALYZE` is MariaDB's plan of a statement with its own measures. */
const READING_WORDS: ReadonlySet<string> = new Set([
  "SELECT",
  "WITH",
  "VALUES",
  "TABLE",
  "SHOW",
  "DESCRIBE",
  "DESC",
  "EXPLAIN",
  "ANALYZE",
]);

/** `#` opens a comment on every MySQL server, whatever comes after it. */
const GRAMMAR: SqlGrammar = { ...DEFAULT_SQL_GRAMMAR, hash: "comment" };

/** A comment whose text one server runs and another reads over, by its version: `/*!`, and `/*M!` on MariaDB. */
const CONDITIONAL_COMMENT = /^\/\*M?!/;

/**
 * Refuses a statement that begins with anything but a reading word, or a bracket around a query, behind any white space
 * and comments. A conditional comment in front of the first word is refused, since which word is the first is the
 * server's to say then.
 *
 * @throws {RefusedBeforeSendError} When the statement is not sent.
 */
export function assertAgentStatementReads(sql: string): void {
  let at = 0;
  let span = readSqlSpan(sql, at, GRAMMAR);
  while (span?.kind === "whitespace" || span?.kind === "line-comment" || span?.kind === "block-comment") {
    if (CONDITIONAL_COMMENT.test(sql.slice(at, at + 4))) break;
    at = span.end;
    span = readSqlSpan(sql, at, GRAMMAR);
  }
  const word = /^\w+/.exec(sql.slice(at))?.[0].toUpperCase();
  if (sql[at] === "(" || (word !== undefined && READING_WORDS.has(word))) return;
  throw new RefusedBeforeSendError(
    "An agent's statement begins with SELECT, WITH, VALUES, TABLE, SHOW, DESCRIBE, DESC, EXPLAIN, ANALYZE or a bracket, with no conditional comment (/*! or /*M!) before it, so this one was not sent.",
  );
}
