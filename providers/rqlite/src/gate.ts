/**
 * What a statement does, read from its own words before anything is sent: whether it reads or writes, and so which route
 * of the server it goes to. Only a statement whose words say that it writes goes to the route that writes. Everything
 * else goes to the one that refuses a write, so a mistake here ends in a refusal of the server and not in a change.
 *
 * rqlite keeps nothing for a client between two requests. What would only make sense in a session, or would act on
 * the node and not on the database, is refused on every connection.
 */
import { readOperativeKeyword } from "@libredb/provider-sdk/sql";
import { refusedBeforeSend } from "./errors";
import { GRAMMAR, isSign, type Reading, type Token } from "./texts";

export interface Verdict {
  readonly route: "read" | "write";
  /** The word that says what the statement does, in capitals. */
  readonly verb: string;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));

const CHANGES_ROWS = words("INSERT UPDATE DELETE REPLACE");
const WRITES = words("INSERT UPDATE DELETE REPLACE CREATE DROP ALTER ANALYZE REINDEX VACUUM");
const PLANNED = words("SELECT VALUES WITH INSERT UPDATE DELETE REPLACE");
const TRANSACTION = words("BEGIN COMMIT END ROLLBACK SAVEPOINT RELEASE");
/** What may stand between CREATE, DROP or ALTER and the name of its object. */
const BEFORE_NAME = words("CREATE DROP ALTER UNIQUE VIRTUAL TABLE VIEW INDEX TRIGGER IF NOT EXISTS");

/** The PRAGMAs that read, with a word in brackets where one picks what is read. */
const READS = words(
  "table_info table_xinfo table_list index_list index_info index_xinfo foreign_key_list foreign_key_check integrity_check quick_check",
);
/** The PRAGMAs that read where nothing stands behind them. */
const STATES = words(
  "application_id collation_list compile_options database_list encoding foreign_keys freelist_count function_list module_list page_count page_size pragma_list schema_version user_version",
);
/** The PRAGMAs that write a number into the database itself. */
const SETS = words("application_id user_version");

const NO_SESSION =
  "This PRAGMA is not one this package sends: rqlite keeps no session for a client, so a setting would not belong to this connection.";
const NO_PRAGMA_TABLE =
  "The text holds a name pragma_<name> that this package does not send, as a table, a column or a whole text in quotes.";
const NO_TRANSACTION = "rqlite keeps no transaction open for a client. Every statement is one of its own.";
const NO_TEMPORARY = "A temporary object of rqlite does not belong to this connection, and no read sees it.";
const ONE_DATABASE = "rqlite holds one database and attaches no other.";
const WRITES_FILE = "VACUUM INTO would write a file on the node.";
const NOT_PLANNED = "EXPLAIN is sent for SELECT, VALUES, WITH, INSERT, UPDATE, DELETE and REPLACE alone.";

/** The word `token` is, in capitals, or an empty text for anything else. */
const wordOf = (token: Token | undefined): string => (token?.kind === "word" ? token.value.toUpperCase() : "");

/** Whether `rest` is one number, with a sign or without. */
function isNumber(rest: readonly Token[]): boolean {
  const [first, ...more] = isSign(rest[0], "-") || isSign(rest[0], "+") ? rest.slice(1) : rest;
  return first?.kind === "word" && /^\d/.test(first.value) && more.length === 0;
}

/** What stands in brackets where `rest` is that alone. */
function inBrackets(rest: readonly Token[]): readonly Token[] | undefined {
  return isSign(rest[0], "(") && isSign(rest.at(-1), ")") ? rest.slice(1, -1) : undefined;
}

function pragmaRoute(tokens: readonly Token[]): Verdict["route"] {
  const [name, ...rest] = isSign(tokens[1], ".") ? tokens.slice(2) : tokens;
  const pragma = name?.value.toLowerCase() ?? "";
  if (rest.length === 0 && (READS.has(pragma) || STATES.has(pragma))) return "read";
  const inner = inBrackets(rest);
  if (inner?.length === 1 && READS.has(pragma)) return "read";
  if (SETS.has(pragma) && isNumber(inner ?? (isSign(rest[0], "=") ? rest.slice(1) : []))) return "write";
  throw refusedBeforeSend(NO_SESSION);
}

/**
 * Whether a text names a PRAGMA as a table that is on neither list. SQLite takes the name in any quotes, single
 * ones too, so a value cannot be told from it. The PRAGMA `pragma_list` is called as such a table would be.
 */
function namesOtherPragma(tokens: readonly Token[]): boolean {
  return tokens.some(({ value }) => {
    if (value.toLowerCase() === "pragma_list") return false;
    const pragma = /^pragma_(\w+)$/i.exec(value)?.[1]?.toLowerCase();
    return pragma !== undefined && !READS.has(pragma) && !STATES.has(pragma);
  });
}

/** Whether a CREATE, DROP or ALTER is about an object of the schema `temp`. */
function isTemporary(tokens: readonly Token[]): boolean {
  if (/^TEMP(?:ORARY)?$/.test(wordOf(tokens[1]))) return true;
  const at = tokens.findIndex((token) => !BEFORE_NAME.has(wordOf(token)));
  return tokens[at]?.value.toLowerCase() === "temp" && isSign(tokens[at + 1], ".");
}

/** @throws The refusal of a statement that is sent on no connection. */
export function verdictOf({ statement, tokens }: Reading): Verdict {
  const verb = wordOf(tokens[0]);
  if (namesOtherPragma(tokens)) throw refusedBeforeSend(NO_PRAGMA_TABLE);
  if (TRANSACTION.has(verb)) throw refusedBeforeSend(NO_TRANSACTION);
  if (verb === "ATTACH" || verb === "DETACH") throw refusedBeforeSend(ONE_DATABASE);
  if (/^(?:CREATE|DROP|ALTER)$/.test(verb) && isTemporary(tokens)) throw refusedBeforeSend(NO_TEMPORARY);
  if (verb === "VACUUM" && tokens.some((token) => wordOf(token) === "INTO")) throw refusedBeforeSend(WRITES_FILE);
  if (verb === "PRAGMA") return { route: pragmaRoute(tokens.slice(1)), verb };
  if (verb === "EXPLAIN") {
    const planned = wordOf(tokens[1]) === "QUERY" && wordOf(tokens[2]) === "PLAN" ? tokens[3] : tokens[1];
    if (!PLANNED.has(wordOf(planned))) throw refusedBeforeSend(NOT_PLANNED);
    return { route: "read", verb };
  }
  const operative = verb === "WITH" ? (readOperativeKeyword(statement, GRAMMAR)?.keyword.toUpperCase() ?? verb) : verb;
  return { route: WRITES.has(operative) ? "write" : "read", verb: operative };
}

/** Whether the server's count of changed rows is about this statement: for any other it repeats an earlier one's. */
export const changesRows = ({ verb }: Verdict): boolean => CHANGES_ROWS.has(verb);
