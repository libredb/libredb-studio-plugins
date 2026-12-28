/**
 * What the text of a statement says of its answer (`pages.ts`): whether the statement only reads, so that a page of it
 * may be asked for a second time, and whether it may group its rows, so that a small page takes the server long.
 *
 * The first rule is positive, since a statement asked for twice runs twice: what does not begin as one that reads is sent
 * once. CQL has no statement that writes behind one of these words: a SELECT holds no other statement, and the
 * functions it may call cannot reach the cluster.
 */
import { findCodeWord, readLeadingKeyword } from "@libredb/provider-sdk/sql";
import { CASSANDRA_SQL_GRAMMAR } from "./agent-boundary";

/** The first words of the statements that answer rows and change nothing. */
const READING_WORDS: readonly string[] = ["SELECT", "LIST", "DESCRIBE", "DESC"];

/** Whether the first word of `statement`, comments and whitespace before it aside, is one of a statement that reads. */
export function onlyReads(statement: string): boolean {
  return READING_WORDS.includes(readLeadingKeyword(statement, CASSANDRA_SQL_GRAMMAR)?.keyword ?? "");
}

/**
 * Whether `statement` may group its rows, which one that holds the word GROUP as code may. A column of that name is
 * taken for it too, which costs its statement larger pages and nothing else.
 */
export function mayGroup(statement: string): boolean {
  return findCodeWord(statement, "GROUP", 0, CASSANDRA_SQL_GRAMMAR) !== null;
}
