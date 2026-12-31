/**
 * The gate: what a read-only connection runs, decided by the statement's first word and by the table functions it calls,
 * before anything is sent. Beside it every request of such a connection asks the server for a read-only run (client.ts).
 */
import { refusedBeforeSend } from "./errors";
import { callsOf, settingsOf, type Statement } from "./statement";

const NOT_A_READ =
  "This connection is read-only and runs SELECT, WITH, SHOW, DESCRIBE, EXISTS and EXPLAIN. Nothing was sent.";
const reachesOutside = (name: string): string =>
  `This connection is read-only, and ${name}() reaches a file, another server or a program. Nothing was sent.`;
const unknownTable = (name: string): string =>
  `This connection is read-only, and this package does not know what ${name}() reads. Nothing was sent.`;
const ESCAPED_NAME =
  "This connection is read-only and calls no function whose name is written with a backslash. Nothing was sent.";
const refusedSetting = (name: string): string =>
  `This connection is read-only, and this package does not know what the setting ${name.slice(0, 100)} does with its value. Leave it out. Nothing was sent.`;
const ESCAPED_SETTING =
  "This connection is read-only and takes no setting whose name is written with a backslash. Nothing was sent.";
const NOT_READ_WHOLE =
  "This connection is read-only, and this text has too many quotes, comments or $ that never close to be read. Nothing was sent.";

/** The table functions that read this server or make rows. */
export const READS_HERE: ReadonlySet<string> = new Set([
  "changelog",
  "dedup",
  "dictionary",
  "generate_random",
  "hop",
  "null",
  "numbers",
  "numbers_mt",
  "rowify",
  "session",
  "table",
  "tumble",
  "values",
  "view",
  "viewexplain",
  "zeros",
  "zeros_mt",
]);

/** Those that reach a file, another server or a program, with the ones only some builds of the server have. */
export const REACHES_OUTSIDE: ReadonlySet<string> = new Set([
  "call",
  "cosn",
  "executable",
  "file",
  "iceberg",
  "input",
  "python",
  "python_pipe",
  "python_query",
  "python_table",
  "remote",
  "remote_secure",
  "s3",
  "s3cluster",
  "url",
]);

/**
 * The settings a read-only connection takes a text for, each with what the server does with it. What another one does
 * is not known here, so it may be given a number and nothing else. None of these takes a query, an address, a file, a
 * format or the name of a function or a stream.
 */
const TAKES_TEXT: ReadonlySet<string> = new Set([
  // One word of a closed list: how times are read and written.
  "date_time_input_format",
  "date_time_output_format",
  // The same: in memory, or on the disk too.
  "default_hash_join",
  "default_hash_table",
  // The same: how a JOIN is done, and which one is meant where the text does not say.
  "join_algorithm",
  "join_default_strictness",
  // The same: which rows are in the totals, and what UNION alone means.
  "totals_mode",
  "union_default_mode",
  // A remark, kept beside the text of the statement in the server's list of past ones.
  "log_comment",
  // Whether stored rows are read or new ones.
  "query_mode",
  // Where a read begins: `earliest`, `latest`, a time or a number.
  "seek_to",
  // Between which times stored rows are given again, and the column of the stream those times stand in.
  "replay_end_time",
  "replay_start_time",
  "replay_time_column",
]);

/**
 * Refuses what a read-only connection does not run, by what the statement is and not by what its plan would be. What
 * cannot be told is refused: a name the server may read otherwise, and in the place of a table one of neither list,
 * unless it is given its arguments by name, as a view with parameters is.
 */
export function refuseWrite(readOnly: boolean, statement: Statement): void {
  if (!readOnly) return;
  if (statement.kind !== "read" && statement.kind !== "show") throw refusedBeforeSend(NOT_A_READ);
  if (!statement.readWhole) throw refusedBeforeSend(NOT_READ_WHOLE);
  for (const { name, escaped, asTable, named } of callsOf(statement)) {
    if (escaped) throw refusedBeforeSend(ESCAPED_NAME);
    if (REACHES_OUTSIDE.has(name)) throw refusedBeforeSend(reachesOutside(name));
    if (asTable && !named && !READS_HERE.has(name)) throw refusedBeforeSend(unknownTable(name));
  }
  for (const { name, escaped, value } of settingsOf(statement)) {
    if (escaped) throw refusedBeforeSend(ESCAPED_SETTING);
    if (value !== "number" && !(value === "text" && TAKES_TEXT.has(name)))
      throw refusedBeforeSend(refusedSetting(name));
  }
}

/**
 * Whether a read names a stream through a function this package knows, and through no other. The server runs these for
 * a user who may write only where it is told that a run may change its settings (client.ts). In every other case it is
 * told that nothing may be changed, so that it holds back itself what the gate could not name.
 */
export function readsStreamFunctions(statement: Statement): boolean {
  const called = callsOf(statement).filter(({ asTable }) => asTable);
  return called.length > 0 && called.every(({ name, qualified }) => !qualified && READS_HERE.has(name));
}
