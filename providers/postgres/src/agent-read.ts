/**
 * Which functions an agent's read may call: the names its text calls, and what the server's catalog says of them.
 *
 * `BEGIN READ ONLY` keeps a statement from changing the database's rows. It says nothing about a function that acts
 * somewhere else, on another session, on the server or over a connection of its own, and `PUBLIC` may execute most of
 * those the server brings. So before a read is sent, the functions it names are looked up in `pg_proc`, inside the
 * read's own transaction, and the statement is refused when it names one that
 *
 * - came with the server or with an extension, is VOLATILE and is not known to only read (`reading-functions.ts`). Its
 *   language does not matter: Citus writes `run_command_on_workers`, which runs a text on other servers, in PL/pgSQL;
 * - belongs to the database, is VOLATILE and runs with its owner's rights (`SECURITY DEFINER`), which the check of the
 *   role at open did not look at, or is written in an untrusted language, whose code the server does not hold back;
 * - runs a text it is given, as a statement or as a part of one, although it is declared STABLE or IMMUTABLE
 *   (`TEXT_RUNNERS`).
 *
 * What the catalog declares is taken at its word. A function of the database's own that is written in a trusted
 * language, as SQL and PL/pgSQL are, and runs with its caller's rights is sent, whatever its body calls, and so is a
 * view: following a body would imitate the server, and a statement the body composes at run time escapes any reading of
 * it. An agent role of its own, without EXECUTE on what it does not need, is the boundary for those.
 *
 * A NAME DECIDES, not a schema. A name before a parenthesis is compared with every function of that name in the
 * database, so a name that is refused in one schema is refused in each, and no search path has to be followed. Only
 * CockroachDB's `crdb_internal`, whose functions its catalog leaves out, may stand in none. The alias of a table with
 * a list of columns looks like a call and is held to the same. Attribute notation (`x.f`, which
 * calls `f(x)`, and which CockroachDB does not have) looks like any column of a table, so there the server's own answer
 * narrows it: it finds a function by the search path alone (`pg_function_is_visible`), and calls it with one argument.
 *
 * THE TEXT is read by PostgreSQL's lexical rules, by this module alone. The SDK's reader (`readSqlSpan`) keeps to the
 * rules every engine shares and reads two of these otherwise: to PostgreSQL every character outside ASCII is a letter,
 * so `a→$$` is a name and opens no dollar quoted text. What a setting of the server, the encoding of the database or
 * CockroachDB reads differently is refused and never imitated: a comment stands apart from what is before it, and the
 * name of a call holds ASCII letters, digits, `_` and `$` alone. So is a call that names no function.
 */
import { RefusedBeforeSendError } from "./errors";
import { EXTENSION_READING_FUNCTIONS, SERVER_READING_FUNCTIONS } from "./reading-functions";

/** The names a statement could call a function by. */
export interface FunctionNames {
  /** The names a parenthesis follows: a call, or a word of the grammar the lookup finds no function for. */
  readonly called: readonly string[];
  /** The names that stand after a dot and before no parenthesis: a column, a table, or attribute notation. */
  readonly dotted: readonly string[];
}

/** One function of the server's catalog that bears a name the statement uses. */
export interface CatalogFunction {
  readonly schema: string;
  readonly name: string;
  readonly volatile: boolean;
  /** Whether it runs with its owner's rights (`SECURITY DEFINER`). */
  readonly definer: boolean;
  /** Whether its language is a trusted one, as SQL and PL/pgSQL are and C is not. */
  readonly trusted: boolean;
  /** The extension that brought it, or null. */
  readonly extension: string | null;
}

/** The client a read runs on, as far as the lookup needs it. */
interface CatalogReader {
  query(sql: string, values: unknown[]): Promise<{ readonly rows: unknown[] }>;
}

const SERVER_READERS: ReadonlySet<string> = new Set([...SERVER_READING_FUNCTIONS.values()].flat());

// ----------------------------------------------------------------------------
// The text
// ----------------------------------------------------------------------------

// PostgreSQL's own classes (src/backend/parser/scan.l): every character outside ASCII is a letter, a no-break space
// among them, and a dollar sign continues a name.
const SPACE = /[ \t\n\r\f\v]+/y;
const NAME = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;
const LINE_COMMENT = /--[^\n\r]*/y;
/** What a name may hold where a parenthesis follows, so that quotes keep its case and add nothing else. */
const PLAIN_NAME = /^[\w$]+$/;

/** CockroachDB's schema of its own internals. */
const INTERNALS = "crdb_internal";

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

/** How many backslashes stand right before `position`. */
function backslashesBefore(sql: string, position: number): number {
  let first = position;
  while (sql[first - 1] === "\\") first--;
  return position - first;
}

/**
 * The end of the white space or the comment at `position`, or `position` where neither stands.
 *
 * A comment begins at the start of the text or after white space. Right after another character it is refused: there
 * PostgreSQL ends an operator before the comment, and CockroachDB reads `#--` as `#-` and a minus and `//*` as an
 * operator and a star (measured on 26.4.1).
 */
function triviaEnd(sql: string, position: number): number {
  const inLine = sql.startsWith("--", position);
  if (!inLine && !sql.startsWith("/*", position)) return position + matched(SPACE, sql, position).length;
  if (position > 0 && matched(SPACE, sql, position - 1) === "") {
    throw refused(
      "a comment in it begins right after another character, where servers disagree on what is a comment. " +
        "Put a space before it.",
    );
  }
  if (!inLine) return blockCommentEnd(sql, position);
  const end = position + matched(LINE_COMMENT, sql, position).length;
  // PostgreSQL ends the comment at a carriage return, CockroachDB only at a line feed (measured on 26.4.1).
  if (sql[end] === "\r" && end + 1 < sql.length && sql[end + 1] !== "\n") {
    throw refused("a comment in it holds a carriage return without a line feed, where servers disagree on its end.");
  }
  return end;
}

/**
 * The end of the text or the quoted name that opens at `position`, a doubled quote being one of its characters.
 *
 * An odd run of backslashes right before a quote of a text is refused: whether the text ends there depends on its
 * prefix (`E'...'`), on a literal it continues on the next line, and on `standard_conforming_strings`.
 */
function quotedEnd(sql: string, position: number): number {
  const quote = sql.charAt(position);
  let end = sql.indexOf(quote, position + 1);
  for (; end !== -1; end = sql.indexOf(quote, end + 2)) {
    if (quote === "'" && backslashesBefore(sql, end) % 2 === 1) {
      throw refused(
        "a backslash stands before a quote in it, and a setting of the server decides what that means. " +
          "Double the quote, use another escape character, or write the backslash itself as E'\\\\'.",
      );
    }
    if (sql[end + 1] !== quote) return end + 1;
  }
  throw refused(`a ${quote === "'" ? "text" : "quoted name"} in it never ends.`);
}

/**
 * The end of the dollar quoted text that `tag` opens at `position`.
 *
 * A tag of other than plain characters is refused, since two that differ here can be one to the server, which then ends
 * the text elsewhere: the driver sends each half of a character as U+FFFD, and EUC_JP stores U+00A6 and U+FFE4 alike.
 */
function dollarQuotedEnd(sql: string, position: number, tag: string): number {
  if (/\P{ASCII}/u.test(tag)) {
    throw refused("a dollar quoted text in it has a tag with a character outside ASCII. Write $$, or a plain tag.");
  }
  const close = sql.indexOf(tag, position + tag.length);
  if (close === -1) throw refused("a dollar quoted text in it never ends.");
  return close + tag.length;
}

/**
 * The names PostgreSQL could look an unquoted `name` up by: it folds the ASCII letters, and in a database of a single
 * byte encoding the others too.
 */
function foldings(name: string): readonly [string, ...string[]] {
  const ascii = name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const every = ascii.replace(/\P{ASCII}/gu, (letter) => (letter === "\u0130" ? "i" : letter.toLowerCase()));
  return ascii === every ? [ascii] : [ascii, every];
}

/** A name as the scan reads it: what the server could look it up by, and after a dot what stands before that. */
interface DottedName {
  readonly names: readonly [string, ...string[]];
  readonly after: readonly string[] | undefined;
}

/**
 * The name a parenthesis follows, as the server looks it up.
 *
 * One that is no `PLAIN_NAME` is refused, before the last dot too, since CockroachDB calls by it what no row of the
 * catalog names so (measured on 26.4.1): it takes `"pg_catalog.set_config"`, quoted as one name, for that function,
 * folds the letters outside ASCII of a name without quotes, so that `pg_try_adv\u0131sory_lock` is
 * `pg_try_advisory_lock`, and composes a letter and its mark in quotes too.
 *
 * So is one in its `crdb_internal` that is not known to only read. Its `pg_proc` leaves functions of that schema out
 * (measured on 26.4.1: `increment_feature_counter` ran and no row names it), one that runs a text among them, so there
 * the catalog's silence proves nothing.
 */
function calledName({ names: [name], after = [] }: DottedName): string {
  const strange = [name, ...after].find((part) => !PLAIN_NAME.test(part));
  if (strange !== undefined) {
    throw refused(
      `"${strange}" stands before a parenthesis in it, and servers look such a name up in different ways. ` +
        "Only ASCII letters, digits, _ and $ can stand in a name there.",
    );
  }
  if (after.includes(INTERNALS) && !SERVER_READERS.has(name)) {
    throw refused(`it calls ${INTERNALS}.${name}, which is not among the functions known to only read.`);
  }
  return name;
}

/**
 * The names `sql` could call a function by, read in one pass.
 *
 * @throws {RefusedBeforeSendError} When the text cannot be read as every server it may reach reads it, or holds the word
 *   `DO`, wherever it stands: CockroachDB runs the block of an `EXPLAIN ANALYZE DO` too (measured on 26.4.1).
 */
export function functionNames(sql: string): FunctionNames {
  const called = new Set<string>();
  const dotted = new Set<string>();
  /** The name read last, until what stands after it says what it is. */
  let last: DottedName | undefined;
  /** After a dot, what the token before it could be read as: a name's foldings, or nothing. */
  let before: readonly string[] | undefined;
  /** Whether the token before was a closing bracket. */
  let bracketClosed = false;

  const settle = (next: string): void => {
    if (last === undefined) return;
    if (next === "(") {
      called.add(calledName(last));
    } else if (last.after !== undefined) {
      for (const name of last.names) dotted.add(name);
    }
  };

  for (let position = 0; position < sql.length;) {
    const trivia = triviaEnd(sql, position);
    if (trivia > position) {
      position = trivia;
      continue;
    }
    const character = sql.charAt(position);
    // CockroachDB calls a function by its number, `[FUNCTION 100121]()` (measured on 26.4.1). No server calls anything
    // else in brackets.
    if (bracketClosed && character === "(") {
      throw refused("a call in it does not name its function, as [FUNCTION 100121]() does not. Call it by its name.");
    }
    settle(character);
    const previous = last?.names ?? [];
    last = undefined;
    const word = matched(NAME, sql, position);
    const tag = character === "$" ? matched(DOLLAR_TAG, sql, position) : "";
    let end = position + 1;
    if (word !== "") {
      end = position + word.length;
      if (before === undefined && /^do$/i.test(word)) {
        throw refused(
          "the word DO opens a block whose code is a text, which is not read here. " +
            "A name spelled so goes in double quotes.",
        );
      }
      if (/^u$/i.test(word) && sql.startsWith('&"', end)) {
        throw refused('a name in it is written in Unicode escapes (U&"..."). Write it as it is, in double quotes.');
      }
      last = { names: foldings(word), after: before };
    } else if (character === '"') {
      end = quotedEnd(sql, position);
      last = { names: [sql.slice(position + 1, end - 1).replaceAll('""', '"')], after: before };
    } else if (character === "'") {
      end = quotedEnd(sql, position);
    } else if (tag !== "") {
      end = dollarQuotedEnd(sql, position, tag);
    }
    before = character === "." ? previous : undefined;
    bracketClosed = character === "]";
    position = end;
  }
  settle("");
  return { called: [...called], dotted: [...dotted] };
}

// ----------------------------------------------------------------------------
// The catalog
// ----------------------------------------------------------------------------

/**
 * The functions that run a text they are given although they are declared STABLE or IMMUTABLE, by their extension: a
 * whole statement, an expression, the name of a table or a column, or a function the caller names. A form of the same
 * name that takes no text is refused with them. Those declared VOLATILE, as `query_to_xml` and `dblink` are, need no
 * list.
 */
const TEXT_RUNNERS: ReadonlyMap<string, readonly string[]> = new Map([
  ["address_standardizer", ["debug_standardize_address", "standardize_address"]],
  ["postgis", ["st_findextent"]],
  [
    "postgis_raster",
    [
      "_st_mapalgebra",
      "_st_valuecount",
      "st_mapalgebra",
      "st_mapalgebraexpr",
      "st_mapalgebrafct",
      "st_mapalgebrafctngb",
      "st_valuecount",
      "st_valuepercent",
    ],
  ],
  ["postgis_topology", ["totaltopologysize"]],
  ["tablefunc", ["connectby", "crosstab", "crosstab2", "crosstab3", "crosstab4"]],
  ["xml2", ["xpath_table"]],
]);

/** The schemas a function of the server itself lives in. */
const SERVER_SCHEMAS: readonly string[] = ["pg_catalog", "information_schema"];

/** The server's own `=`. A bare one is looked up along the `search_path`, as is the one `IN` stands for. */
const EQUALS = "OPERATOR(pg_catalog.=)";

/**
 * The functions of the catalog that bear one of the names `$1` calls or `$2` states after a dot, and that a read may
 * have to do without: the VOLATILE ones, and the ones that run a text. A `name[]` cuts each name where the server cuts
 * it. Left out are those no statement calls: a function that takes an `internal` argument (2281), such as the method
 * `TABLESAMPLE system (1)` names, and a trigger's (2279, 3838). The numbers are PostgreSQL's fixed type OIDs, since
 * CockroachDB knows no type named `internal` or `event_trigger`. Its `crdb_internal` is left out too: `calledName`
 * decides on it, and the `log` there would refuse the logarithm. Where the search path holds that schema, and so a
 * plain name finds its functions, a row of its name says so.
 *
 * Every relation, function, operator and type is named in `pg_catalog`, for the reason `AGENT_ROLE_PRIVILEGE_SQL`
 * gives.
 */
export const AGENT_FUNCTIONS_SQL = `
        SELECT n.nspname AS schema, p.proname AS name, p.provolatile ${EQUALS} 'v' AS volatile, p.prosecdef AS definer,
               COALESCE(l.lanpltrusted, false) AS trusted,
               (SELECT e.extname
                  FROM pg_catalog.pg_depend d
                  JOIN pg_catalog.pg_extension e ON e.oid ${EQUALS} d.refobjid
                 WHERE d.classid ${EQUALS} 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid ${EQUALS} p.oid
                   AND d.refclassid ${EQUALS} 'pg_catalog.pg_extension'::pg_catalog.regclass
                   AND d.deptype ${EQUALS} 'e') AS extension
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid ${EQUALS} p.pronamespace
          LEFT JOIN pg_catalog.pg_language l ON l.oid ${EQUALS} p.prolang
         WHERE NOT n.nspname ${EQUALS} '${INTERNALS}'
           AND (p.provolatile ${EQUALS} 'v'
                OR p.proname ${EQUALS} ANY ('{${[...TEXT_RUNNERS.values()].flat().join(",")}}'::pg_catalog.name[]))
           AND NOT p.prorettype ${EQUALS} ANY ('{2279,3838}'::pg_catalog.oid[])
           AND NOT 2281 ${EQUALS} ANY (p.proargtypes)
           AND (p.proname ${EQUALS} ANY ($1::pg_catalog.name[])
                OR (p.proname ${EQUALS} ANY ($2::pg_catalog.name[]) AND p.pronargs OPERATOR(pg_catalog.>=) 1
                    AND (p.pronargs OPERATOR(pg_catalog.-) p.pronargdefaults) OPERATOR(pg_catalog.<=) 1
                    AND pg_catalog.pg_function_is_visible(p.oid)))
        UNION ALL
        SELECT '${INTERNALS}', '', true, false, false, NULL
         WHERE '${INTERNALS}' ${EQUALS} ANY (pg_catalog.current_schemas(false))
           AND pg_catalog.cardinality($1::pg_catalog.name[]) OPERATOR(pg_catalog.>) 0
      `;

/** The functions the catalog lists for `names`, asked on the read's own client; a statement with none asks nothing. */
export async function functionsNamed(client: CatalogReader, names: FunctionNames): Promise<CatalogFunction[]> {
  if (names.called.length === 0 && names.dotted.length === 0) return [];
  const { rows } = await client.query(AGENT_FUNCTIONS_SQL, [[...names.called], [...names.dotted]]);
  return rows as CatalogFunction[];
}

/** Why a read may not name a function: it may act, it is the database's own and unbounded, or it runs a text. */
type Refusal = "acts" | "own" | "runs-text";

/** Why a read may not name `listed`, or undefined where it may. A row that does not say is refused. */
function refusalOf(listed: CatalogFunction): Refusal | undefined {
  const { schema, name, extension } = listed;
  if (extension !== null && TEXT_RUNNERS.get(extension)?.includes(name)) return "runs-text";
  if (listed.volatile === false) return undefined;
  if (extension !== null) return EXTENSION_READING_FUNCTIONS.get(extension)?.includes(name) ? undefined : "acts";
  if (SERVER_SCHEMAS.includes(schema)) return SERVER_READERS.has(name) ? undefined : "acts";
  return listed.definer === false && listed.trusted === true ? undefined : "own";
}

const REASONS: Readonly<Record<Refusal, string>> = {
  acts: "which the server declares VOLATILE and which is not among the functions known to only read.",
  own:
    "which is declared VOLATILE and runs with its owner's rights or in an untrusted language. " +
    "A function that only reads can be declared STABLE, and an alias can have another name.",
  "runs-text": "which runs a statement given to it as a text, and that text is not read here.",
};

/**
 * Refuses a statement that names one of `listed` a read may not call.
 *
 * @throws {RefusedBeforeSendError} Naming each such function once, by its schema, and why.
 */
export function assertReadingFunctions(listed: readonly CatalogFunction[]): void {
  if (listed.some(({ schema }) => schema === INTERNALS)) {
    throw refused(
      `the search path holds ${INTERNALS}, so a plain name can call any function of that schema. ` +
        "Give the role a search path without it.",
    );
  }
  const named = new Map<Refusal, Set<string>>();
  for (const row of listed) {
    const refusal = refusalOf(row);
    if (refusal === undefined) continue;
    named.set(refusal, (named.get(refusal) ?? new Set()).add(`${row.schema}.${row.name}`));
  }
  if (named.size === 0) return;
  const reasons = [...named].map(
    ([refusal, names]) => `it uses the name of ${[...names].join(" and ")}, ${REASONS[refusal]}`,
  );
  throw refused(reasons.join(" Also, "));
}
