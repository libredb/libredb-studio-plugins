/**
 * What the text of a statement says of its answer (`pages.ts`): whether the statement only reads, so that a page of it
 * may be asked for a second time, and whether it groups its rows, so that a small page takes the server long.
 *
 * The first rule is positive, since a statement asked for twice runs twice: what does not begin as one that reads is sent
 * once. CQL has no statement that writes behind one of these words: a SELECT holds no other statement, and the
 * functions it may call cannot reach the cluster.
 */
import {
  findCodeWord,
  readLeadingKeyword,
  readSqlSpan,
  readSqlWord,
  type SqlGrammar,
  type SqlSpan,
} from "@libredb/provider-sdk/sql";
import { CASSANDRA_SQL_GRAMMAR } from "./agent-boundary";

/** The first words of the statements that answer rows and change nothing. */
const READING_WORDS: readonly string[] = ["SELECT", "LIST", "DESCRIBE", "DESC"];

/** What may stand between two words of code. */
const TRIVIA: ReadonlySet<SqlSpan["kind"]> = new Set(["whitespace", "line-comment", "block-comment"]);

/** Whether the first word of `statement`, comments and whitespace before it aside, is one of a statement that reads. */
export function onlyReads(statement: string): boolean {
  return READING_WORDS.includes(readLeadingKeyword(statement, CASSANDRA_SQL_GRAMMAR)?.keyword ?? "");
}

/**
 * CQL as the server reads it: a backslash is a character of a string or a quoted name like any other. The manifest says
 * of it that Studio cannot know, so its readers take a text with one for not closed, and see nothing behind it.
 */
const CQL_READING: SqlGrammar = {
  ...CASSANDRA_SQL_GRAMMAR,
  singleQuoteBackslashEscapes: false,
  doubleQuoteBackslashEscapes: false,
};

/** Whether `statement` groups its rows: whether its code holds GROUP and, comments and whitespace aside, BY after it. */
export function mayGroup(statement: string): boolean {
  let group = findCodeWord(statement, "GROUP", 0, CQL_READING);
  while (group !== null) {
    let at = group.end;
    for (let span = readSqlSpan(statement, at, CQL_READING); span !== null && TRIVIA.has(span.kind);) {
      at = span.end;
      span = readSqlSpan(statement, at, CQL_READING);
    }
    if (readSqlWord(statement, at)?.text === "BY") return true;
    group = findCodeWord(statement, "GROUP", at, CQL_READING);
  }
  return false;
}
