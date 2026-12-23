/**
 * What an agent's read may call: the names its text calls, and what the server says of them.
 *
 * The principal and the class of the compiled statement bound what a read changes in this server's databases. They say
 * nothing of a read that reaches past them, and `public` may use most of what the server brings. So before a read is
 * sent it is refused when it
 *
 * - uses `OPENQUERY`, `OPENROWSET` or `OPENDATASOURCE`. They read a source outside this server by a text or a path the
 *   statement writes. A linked server runs that text with the login its administrator mapped, and what it commits there
 *   no transaction of ours undoes. SQL Server sends it while it COMPILES the statement, under `SET SHOWPLAN_ALL ON` too
 *   (measured on 2022 CU28: the row stayed), so the admission by the plan comes too late for it;
 * - uses `NEXT VALUE FOR`, which advances a sequence a rollback does not set back;
 * - calls a function of the server's own that is not known to only read what its databases hold
 *   (`SYSTEM_READING_FUNCTIONS`). Any login may list the files of the server's machine through
 *   `sys.dm_os_enumerate_filesystem`, and others take an address.
 *
 * A linked server is still read by a four-part name: SQL Server writes the query it sends there, and it is a SELECT.
 * What a view or a function of the database does in its body is its author's, and a principal reaches it by a grant.
 *
 * THE SERVER RESOLVES A NAME, by `OBJECT_ID`, as it resolves it in a statement. Its collation decides which spellings
 * are one name: measured, full width letters are the plain ones, and thousands of characters have no weight at all.
 *
 * THE TEXT is read by T-SQL's lexical rules, measured on 2022 CU28 over every character of the first plane. Where a
 * character changes what stands next to it, it is refused and the server is not imitated: a comment stands apart from
 * what is before it, a number from the word after it, and a `$` stands right before its digits or its name.
 */
import { RefusedBeforeSendError } from "./errors";

/**
 * The functions of the schema `sys` a read may call, in the catalog's spelling: they read what the server knows of its
 * databases, its plans and itself, by an id, a handle or a name. One that takes a path, an address or a statement is
 * not among them, and neither is one Microsoft does not document, unless it only rewrites the value it is given.
 */
export const SYSTEM_READING_FUNCTIONS: ReadonlySet<string> = new Set([
  "dm_db_incremental_stats_properties",
  "dm_db_index_operational_stats",
  "dm_db_index_physical_stats",
  "dm_db_log_info",
  "dm_db_log_stats",
  "dm_db_missing_index_columns",
  "dm_db_objects_disabled_on_compatibility_level_change",
  "dm_db_page_info",
  "dm_db_stats_histogram",
  "dm_db_stats_properties",
  "dm_exec_cached_plan_dependent_objects",
  "dm_exec_cursors",
  "dm_exec_describe_first_result_set_for_object",
  "dm_exec_input_buffer",
  "dm_exec_plan_attributes",
  "dm_exec_query_plan",
  "dm_exec_query_plan_stats",
  "dm_exec_query_statistics_xml",
  "dm_exec_sql_text",
  "dm_exec_text_query_plan",
  "dm_exec_xml_handles",
  "dm_fts_index_keywords",
  "dm_fts_index_keywords_by_document",
  "dm_fts_index_keywords_by_property",
  "dm_fts_index_keywords_position_by_document",
  "dm_fts_parser",
  "dm_io_virtual_file_stats",
  "dm_os_volume_stats",
  "dm_sql_referenced_entities",
  "dm_sql_referencing_entities",
  "fn_builtin_permissions",
  "fn_cdc_decrement_lsn",
  "fn_cdc_get_column_ordinal",
  "fn_cdc_get_max_lsn",
  "fn_cdc_get_min_lsn",
  "fn_cdc_has_column_changed",
  "fn_cdc_increment_lsn",
  "fn_cdc_is_bit_set",
  "fn_cdc_map_lsn_to_time",
  "fn_cdc_map_time_to_lsn",
  "fn_check_object_signatures",
  "fn_get_sql",
  "fn_hadr_backup_is_preferred_replica",
  "fn_hadr_distributed_ag_database_replica",
  "fn_hadr_distributed_ag_replica",
  "fn_hadr_is_primary_replica",
  "fn_helpcollations",
  "fn_listextendedproperty",
  "fn_my_permissions",
  "fn_PageResCracker",
  "fn_PhysLocCracker",
  "fn_PhysLocFormatter",
  "fn_servershareddrives",
  "fn_sqlvarbasetostr",
  "fn_trace_geteventinfo",
  "fn_trace_getfilterinfo",
  "fn_trace_getinfo",
  "fn_translate_permissions",
  "fn_varbintohexstr",
  "fn_varbintohexsubstring",
  "fn_virtualfilestats",
  "fn_virtualservernodes",
]);

/** The rowset functions that read a source outside the server, each a reserved word of T-SQL. */
const OUTSIDE_SOURCES: ReadonlySet<string> = new Set(["OPENDATASOURCE", "OPENQUERY", "OPENROWSET"]);

// White space to T-SQL is every control character and the space, and outside ASCII a no-break space and its like,
// which `markEnd` refuses. A line comment ends at a line feed and at a carriage return.
const SPACE = /[\0- ]+/y;
const LINE_COMMENT = /--[^\n\r]*/y;
// A `$` begins a word right before a letter: `$PARTITION.pf(id)`, and `$node_id` of a graph table. Measured, the server
// never takes a `$` right before a letter for an amount.
const WORD = /(?:[\p{L}_@#]|\$[A-Za-z])[\p{L}\p{M}\p{N}_@#$]*/uy;
// An amount (`$1.50`) has no exponent.
const NUMBER = /(?:\$(?:\d+\.?\d*|\.\d+)|0x[\da-f]*|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d*)?)/iy;
const NAME_CHARACTER = /[\p{L}\p{M}\p{N}_@#$]/uy;
/**
 * The marks of the language that change nothing beside them. A `$` without its digits is none: the server takes the
 * spaces and the sign after it for the amount's, so that `$ --1` is no comment. A backslash is such a sign to it too,
 * and so are 33 characters outside ASCII.
 */
const MARK = /[-+*/%&|^~=<>!(),;:.{}]/y;

/** The most names one lookup holds: each is a parameter of a request, which holds 2,100. */
const MAX_NAMES = 2_000;

/** What closes a text and each kind of quoted name, and what the refusal of one that never closes calls it. */
const QUOTES: Readonly<Record<string, { readonly close: string; readonly what: string }>> = {
  "'": { close: "'", what: "a text" },
  '"': { close: '"', what: "a quoted name" },
  "[": { close: "]", what: "a bracketed name" },
};

function refused(why: string): RefusedBeforeSendError {
  return new RefusedBeforeSendError(`The statement was not sent: ${why}`);
}

/** What `pattern`, a sticky one, matches of `sql` at `position`, or an empty text. */
function matched(pattern: RegExp, sql: string, position: number): string {
  pattern.lastIndex = position;
  return pattern.exec(sql)?.[0] ?? "";
}

/** The end of the block comment that opens at `position`. They nest. */
function blockCommentEnd(sql: string, position: number): number {
  const marks = /\/\*|\*\//g;
  marks.lastIndex = position + 2;
  let depth = 1;
  while (depth > 0) {
    const mark = marks.exec(sql);
    if (mark === null) throw refused("a comment in it never ends.");
    depth += mark[0] === "/*" ? 1 : -1;
  }
  return marks.lastIndex;
}

/**
 * The end of the white space or the comment at `position`, or `position` where neither stands. A comment begins at the
 * start of the text or after white space.
 */
function triviaEnd(sql: string, position: number): number {
  const inLine = matched(LINE_COMMENT, sql, position);
  if (inLine === "" && !sql.startsWith("/*", position)) return position + matched(SPACE, sql, position).length;
  if (position > 0 && matched(SPACE, sql, position - 1) === "") {
    throw refused("a comment in it begins right after another character. Put a space before it.");
  }
  return inLine === "" ? blockCommentEnd(sql, position) : position + inLine.length;
}

/** The end of the text or the quoted name that opens at `position`, a doubled closing mark being one of its characters. */
function quotedEnd(sql: string, position: number, close: string, what: string): number {
  let end = sql.indexOf(close, position + 1);
  while (end !== -1 && sql[end + 1] === close) end = sql.indexOf(close, end + 2);
  if (end === -1) throw refused(`${what} in it never ends.`);
  return end + 1;
}

/** The end of the number at `position`. T-SQL lets a name begin right where it ends (`TOP 1sys.f()` is a call). */
function numberEnd(sql: string, position: number, number: string): number {
  const end = position + number.length;
  if (matched(NAME_CHARACTER, sql, end) !== "") {
    throw refused("a number in it runs into a word. Put a space between them.");
  }
  return end;
}

/** The end of the mark at `position`. Any other character is refused: outside ASCII many are white space to the server. */
function markEnd(sql: string, position: number): number {
  if (matched(MARK, sql, position) !== "") return position + 1;
  if (sql.charAt(position) === "$") {
    throw refused("a $ in it has no digits right after it. Write an amount as a number.");
  }
  const code = sql.codePointAt(position) ?? 0;
  const written = code > 0x7f ? `U+${code.toString(16).toUpperCase().padStart(4, "0")}` : String.fromCodePoint(code);
  throw refused(`the character ${written} in it can stand only in a text or in brackets.`);
}

/** Refuses the last three unquoted words that stand in a row, in capitals, where the last completes a refused form. */
function refuseWords(words: readonly string[]): void {
  const last = words.at(-1) ?? "";
  if (OUTSIDE_SOURCES.has(last)) {
    throw refused(
      `${last} reads a source outside this server by a text or a path of its own. ` +
        "A table of a linked server is read by its four-part name.",
    );
  }
  if (words.join(" ") === "NEXT VALUE FOR") {
    throw refused("NEXT VALUE FOR advances a sequence, which nothing sets back.");
  }
}

/**
 * How the server could read a called `name`. A name may begin with a dot, its first parts left out, so an unquoted word
 * before the first dot may be the grammar's: `FROM.sys.f()` calls `sys.f` (measured).
 */
function readings(name: string): readonly string[] {
  const word = /^[^."[]+(?=\.)/.exec(name)?.[0];
  return word === undefined ? [name] : [name, name.slice(word.length)];
}

/**
 * The names `sql` calls, each as it is written with nothing between its parts and in each of its readings: every name a
 * parenthesis follows, a word of the grammar such as `IN` among them.
 *
 * @throws {RefusedBeforeSendError} When it reads a source outside the server, advances a sequence, or cannot be read as
 *   the server reads it.
 */
export function calledNames(sql: string): readonly string[] {
  const called = new Set<string>();
  /** The parts and the dots of the name read last, until something else follows it. */
  let name: string[] = [];
  /** The last unquoted words read in a row, three at most, in capitals. */
  let words: readonly string[] = [];
  for (let position = 0; position < sql.length;) {
    const trivia = triviaEnd(sql, position);
    if (trivia > position) {
      position = trivia;
      continue;
    }
    const character = sql.charAt(position);
    const word = matched(WORD, sql, position);
    const number = matched(NUMBER, sql, position);
    const quote = QUOTES[character];
    let end: number;
    if (word !== "") end = position + word.length;
    else if (quote !== undefined) end = quotedEnd(sql, position, quote.close, quote.what);
    else if (number !== "") end = numberEnd(sql, position, number);
    else end = markEnd(sql, position);

    words = word === "" ? [] : [...words.slice(-2), word.toUpperCase()];
    refuseWords(words);
    if (character === "(" && name.length > 0) for (const reading of readings(name.join(""))) called.add(reading);
    const isPart = word !== "" || (quote !== undefined && character !== "'");
    if (character !== "." && !(isPart && name.at(-1) === ".")) name = [];
    if (character === "." || isPart) name.push(sql.slice(position, end));
    position = end;
  }
  if (called.size > MAX_NAMES) throw refused(`it calls more than ${MAX_NAMES.toLocaleString("en-US")} names.`);
  return [...called];
}

/** The statement that lists the server's own functions among `count` names, bound as `@n0`, `@n1` and on. */
export function systemFunctionsSql(count: number): string {
  const names = Array.from({ length: count }, (_, index) => `(@n${index})`).join(", ");
  return `
        SELECT DISTINCT o.name
          FROM (VALUES ${names}) AS called(name)
          JOIN sys.system_objects AS o ON o.object_id = OBJECT_ID(called.name)
         WHERE o.type IN ('AF', 'FN', 'FS', 'FT', 'IF', 'TF')
      `;
}

/**
 * Refuses a read that calls one of `listed`, the rows of `systemFunctionsSql`, unless it is known to only read.
 *
 * @throws {RefusedBeforeSendError} Naming each such function.
 */
export function assertReadingFunctions(listed: readonly unknown[]): void {
  const names = listed.map((row) => String((row as { readonly name?: unknown }).name));
  const unknown = names.filter((name) => !SYSTEM_READING_FUNCTIONS.has(name));
  if (unknown.length === 0) return;
  throw refused(
    `it calls ${unknown.map((name) => `sys.${name}`).join(" and ")}, ` +
      "not among the server's functions known to only read what its databases hold.",
  );
}
