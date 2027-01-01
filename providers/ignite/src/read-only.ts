/**
 * The read-only gate of the editor. While read-only mode holds, the package reads the statement itself and sends only
 * what it knows as a read, for a statement and for a plan of one alike.
 *
 * The rule is an allowlist: a sign, a first word or a called name the gate does not know is refused, never passed on.
 */
import { type Engine, engineOf, GRAMMAR, isIgnite, namesOf } from "./functions";
import { shownSentence } from "./shown";
import { behindBrackets, isSign, leadOf, NO_STATEMENT, type Token, tokensOf, wordOf } from "./statement";

/** The signs both engines know; every other character in code is one the gate cannot place. */
const SIGNS: ReadonlySet<string> = new Set("();,.+-*/%=<>!|&~:{}");
/** The words of a statement that answers rows and changes nothing. */
const READS: ReadonlySet<string | undefined> = new Set(["SELECT", "VALUES"]);
const WRITES: ReadonlySet<string | undefined> = new Set(["INSERT", "UPDATE", "DELETE", "MERGE"]);
/** The words that make a brace an escape of JDBC's, which one engine reads as white space, the braces with it. */
const ESCAPES: ReadonlySet<string | undefined> = new Set(["FN", "D", "T", "TS", "OJ"]);
/** The names of the type whose values the server reads as objects of its own. */
const OBJECT_TYPES: ReadonlySet<string> = new Set(["OTHER", "OBJECT", "JAVA_OBJECT"]);
/** What a text may hold behind a first word that reads, and what is no read: a lock, a new table and a sequence. */
const NO_READS: readonly (readonly string[])[] = [["FOR", "UPDATE"], ["INTO"], ["NEXT", "VALUE"]];
/** The longest part of a word a sentence repeats. */
const MAX_SHOWN = 80;

const READ_ONLY = "this connection is read-only";

function shown(word: string): string {
  return word.length > MAX_SHOWN ? `${word.slice(0, MAX_SHOWN)}...` : word;
}

/** The tokens as that engine reads them, without its escapes, or undefined where a brace opens anything else. */
function withoutEscapes(tokens: readonly Token[]): readonly Token[] | undefined {
  const opened = (at: number): boolean => isSign(tokens[at], "{");
  const isEscape = (at: number): boolean => ESCAPES.has(wordOf(tokens[at + 1])) && !isSign(tokens[at + 2], "(");
  if (tokens.some((_, at) => opened(at) && !isEscape(at))) return undefined;
  return tokens.filter((token, at) => !opened(at) && !opened(at - 1) && !isSign(token, "}"));
}

/** Whether a text changes rows, and not the names or the settings of the server. */
export function holdsRowChange(tokens: readonly Token[]): boolean {
  return WRITES.has(wordOf(tokens[leadOf(tokens)]));
}

/** The place of the word that says what a text does, behind an EXPLAIN too, and what the word is. */
export function readsRows(tokens: readonly Token[]): { readonly at: number; readonly reads: boolean } {
  const first = behindBrackets(tokens, 0);
  if (first > 0 || wordOf(tokens[0]) !== "EXPLAIN") {
    const at = leadOf(tokens);
    return { at, reads: READS.has(wordOf(tokens[at])) };
  }
  const second = wordOf(tokens[1]);
  const at = leadOf(tokens, second === "ANALYZE" ? 2 : second === "PLAN" && wordOf(tokens[2]) === "FOR" ? 3 : 1);
  return { at, reads: READS.has(wordOf(tokens[at])) };
}

/** One level of brackets: the word in front of it, and what stood in it so far. */
interface Level {
  readonly opener: string | undefined;
  selects?: true;
  /** What stands there is the list of tables behind FROM. */
  tables?: boolean;
  /** What stands there is the list behind GROUP BY. */
  groups?: boolean;
  /** What stands there is the list of queries behind WITH. */
  queries?: boolean;
  /** An AS stood in this CAST, so its type may follow, whatever is in front of the AS. */
  typed?: true;
  /** All that stands behind the AS of a CAST is a type, however deep. */
  casts?: true;
}

/** Whether the word at `at` stands where the innermost of `levels` wants a type. */
function isTypePlace(tokens: readonly Token[], at: number, levels: readonly Level[]): boolean {
  if (levels.some(({ casts }) => casts)) return true;
  const before = tokens[at - 1];
  if (isSign(before, ":")) return true;
  const { opener } = levels.at(-1)!;
  if (opener === "CAST") return wordOf(before) === "AS";
  if (opener === "CONVERT") return isSign(before, ",");
  // A type stands right behind the name of its column, and that behind the bracket or a comma.
  const named = before?.kind === "word" || before?.kind === "name";
  return opener === "TABLE" && named && ["(", ","].some((sign) => isSign(tokens[at - 2], sign));
}

/** The words an expression may follow, so one of the operators behind them is none and may be called. */
const BEFORE_VALUE: ReadonlySet<string | undefined> = new Set([
  ...["SELECT", "DISTINCT", "ALL", "TOP", "LIMIT", "OFFSET", "FROM", "ON", "WHERE", "HAVING", "BY", "AND", "OR", "NOT"],
  ...[
    "IN",
    "BETWEEN",
    "LIKE",
    "REGEXP",
    "ESCAPE",
    "IS",
    "ILIKE",
    "CASE",
    "WHEN",
    "THEN",
    "ELSE",
    "AS",
    "USING",
    "VALUES",
    "UNION",
  ],
  ...["EXCEPT", "MINUS", "INTERSECT", "JOIN", "SEPARATOR", "FN", "BOTH", "LEADING", "TRAILING", "FOR", "FIRST", "NEXT"],
  ...["ANY", "SOME", "EXISTS", "TO", "SAMPLE_SIZE", "NEXTVAL", "CURRVAL"],
]);

/** Those more in the newer H2 engine, which a server that is not Apache Ignite 2 reads with. */
const BEFORE_VALUE_IN_NEWER: ReadonlySet<string | undefined> = new Set([
  ...["QUALIFY", "ROWS", "RANGE", "GROUPS", "PERCENT", "TIES", "INTERVAL"],
]);
/** The calls that take a type, the words that begin a query, and those one may stand behind without a bracket. */
const TYPED_CALLS: ReadonlySet<string | undefined> = new Set(["CAST", "CONVERT", "TABLE"]);
const QUERIES: ReadonlySet<string | undefined> = new Set(["SELECT", "VALUES", "FROM", "TABLE", "WITH"]);
const BEFORE_QUERY: ReadonlySet<string | undefined> = new Set([
  ...["EXPLAIN", "ANALYZE", "FOR", "UNION", "ALL", "DISTINCT", "EXCEPT", "MINUS", "INTERSECT"],
]);

/** The words that end the list of tables behind FROM, one that begins a list of values in it among them. */
const BEHIND_TABLES: ReadonlySet<string | undefined> = new Set([
  ...[
    "SELECT",
    "WHERE",
    "GROUP",
    "HAVING",
    "WINDOW",
    "QUALIFY",
    "ORDER",
    "LIMIT",
    "OFFSET",
    "FETCH",
    "SAMPLE_SIZE",
    "FOR",
  ],
  ...["UNION", "EXCEPT", "MINUS", "INTERSECT", "CONNECT", "START", "VALUES"],
]);

/** The words between SELECT and its first value, with how many numbers follow each. */
const COUNTS: ReadonlyMap<string | undefined, number> = new Map([
  ["TOP", 1],
  ["LIMIT", 2],
]);

/** Whether a value or a name may end with the token at `at`, in the older H2 engine or in the `newer` one. */
function endsValue(tokens: readonly Token[], at: number, newer: boolean): boolean {
  const token = tokens[at];
  if (token === undefined) return false;
  // The number behind the TOP of a SELECT, and the two behind its LIMIT, stand in front of its first value.
  if (token.kind === "literal") {
    const head = tokens[at - 1]?.kind === "literal" ? at - 2 : at - 1;
    return !COUNTS.has(wordOf(tokens[head])) || !startsList(tokens, head);
  }
  if (token.kind === "word") {
    // Behind a dot such a word is the name of a column.
    if (newer && BEFORE_VALUE_IN_NEWER.has(wordOf(token))) return isSign(tokens[at - 1], ".");
    return !BEFORE_VALUE.has(wordOf(token));
  }
  return token.kind === "name" || isSign(token, ")");
}

function startsList(tokens: readonly Token[], at: number): boolean {
  return ["SELECT", "DISTINCT", "ALL"].includes(wordOf(tokens[at - 1]) ?? "");
}

/** Whether the word at `at` may begin a query: none does behind a dot, in IS DISTINCT FROM or as the zone of a type. */
function startsQuery(tokens: readonly Token[], at: number): boolean {
  const word = wordOf(tokens[at]);
  if (!QUERIES.has(word) || isSign(tokens[at - 1], ".")) return false;
  if (word === "FROM") return wordOf(tokens[at - 1]) !== "DISTINCT";
  const time = wordOf(tokens[at + 1]) === "LOCAL" ? at + 2 : at + 1;
  return word !== "WITH" || wordOf(tokens[time]) !== "TIME" || wordOf(tokens[time + 1]) !== "ZONE";
}

/** Whether the WITH at `at` begins a list of queries, which no word in the list of tables does. */
function startsQueries(tokens: readonly Token[], at: number, level: Level): boolean {
  const before = tokens[at - 1];
  return level.tables !== true && (before === undefined || isSign(before, "(") || BEFORE_QUERY.has(wordOf(before)));
}

/** A form refused as a whole that begins at `at` behind `opener` and its bracket, or undefined. */
function refusedForm(
  tokens: readonly Token[],
  at: number,
  { opener, newer }: { readonly opener: string | undefined; readonly newer: boolean },
): string | undefined {
  const word = wordOf(tokens[at]);
  if (newer && word === "DISTINCT" && wordOf(tokens[at + 1]) === "ON") return "holds DISTINCT ON";
  const numbers = startsList(tokens, at) ? COUNTS.get(word) : undefined;
  if (numbers !== undefined && isSign(tokens[at + numbers + 1], ":")) {
    return `holds ${word} with a type behind its number`;
  }
  return TYPED_CALLS.has(opener) && startsQuery(tokens, at)
    ? `holds a query without brackets of its own in ${opener}`
    : undefined;
}

/** The types a bracket may stand behind; a CAST takes every one. */
const SIZED_TYPES: ReadonlySet<string> = new Set([
  ...["VARCHAR", "CHAR", "DECIMAL", "NUMERIC", "BINARY", "VARBINARY", "TIMESTAMP", "TIME"],
]);

/** Whether an item of the list behind GROUP BY begins at `at`, which is where one engine groups by several sets. */
function startsGroup(tokens: readonly Token[], at: number, level: Level): boolean {
  return level.groups === true && (wordOf(tokens[at - 1]) === "BY" || isSign(tokens[at - 1], ","));
}

/** Whether `word` at `at`, with a bracket behind it, stands where the grammar has it, so that it is no call. */
function isInPlace(
  tokens: readonly Token[],
  at: number,
  word: string,
  {
    levels,
    engine,
    newer,
  }: { readonly levels: readonly Level[]; readonly engine: Engine | undefined; readonly newer: boolean },
): boolean {
  const before = wordOf(tokens[at - 1]);
  switch (word) {
    case "AND":
    case "OR":
    case "USING":
    case "THEN":
    case "ELSE":
    case "AS":
      return endsValue(tokens, at - 1, newer);
    case "WHEN":
      return before === "CASE" || endsValue(tokens, at - 1, newer);
    case "IN":
    case "BETWEEN":
      return endsValue(tokens, before === "NOT" ? at - 2 : at - 1, newer);
    case "BY":
      return before === "ORDER" || before === "GROUP" || before === "PARTITION";
    case "ANY":
      return levels.at(-1)!.opener !== "TABLE" && ["=", "<", ">"].some((sign) => isSign(tokens[at - 1], sign));
    case "OVER":
    case "FILTER":
      return isSign(tokens[at - 1], ")");
    case "INDEX":
      return before === "USE" && endsValue(tokens, at - 2, newer);
    case "LIMIT":
      return !startsList(tokens, at);
    case "ROLLUP":
    case "CUBE":
      return engine === "calcite" && startsGroup(tokens, at, levels.at(-1)!);
    case "SETS":
      return engine === "calcite" && before === "GROUPING" && startsGroup(tokens, at - 1, levels.at(-1)!);
    case "SYSTEM_RANGE": {
      const { opener, selects, tables } = levels.at(-1)!;
      return (
        (opener === "TABLE" && isSign(tokens[at - 1], "(")) ||
        (selects === true && tables === true && (before === "FROM" || before === "JOIN" || isSign(tokens[at - 1], ",")))
      );
    }
    default:
      return GRAMMAR.has(word) || (SIZED_TYPES.has(word) && isTypePlace(tokens, at, levels));
  }
}

/**
 * Whether the name at `at`, with a bracket behind it, names a query and its columns: `WITH a (x) AS (SELECT`,
 * `AS t (x)` or `(VALUES (1)) t (x)`. No expression stands in one of these places, so none is a call.
 * The first counts only in the list behind WITH: among the tables such a name is a function's.
 */
function namesColumns(tokens: readonly Token[], at: number, level: Level): boolean {
  let close = at + 2;
  while (tokens[close]?.kind === "word" || tokens[close]?.kind === "name" || isSign(tokens[close], ",")) close += 1;
  if (!isSign(tokens[close], ")") || close === at + 2) return false;
  if (wordOf(tokens[at - 1]) === "AS" || isSign(tokens[at - 1], ")")) return true;
  return (
    level.queries === true &&
    wordOf(tokens[close + 1]) === "AS" &&
    isSign(tokens[close + 2], "(") &&
    READS.has(wordOf(tokens[behindBrackets(tokens, close + 2)]))
  );
}

/** What a text calls or converts that is no read this package knows, or undefined. */
function foreignIn(
  tokens: readonly Token[],
  { version, engine }: { readonly version: string | undefined; readonly engine: Engine | undefined },
): string | undefined {
  const names = namesOf(version, engine);
  const newer = !isIgnite(version);
  const levels: Level[] = [{ opener: undefined }];
  for (const [at, token] of tokens.entries()) {
    if (isSign(token, "(")) levels.push({ opener: wordOf(tokens[at - 1]) });
    else if (isSign(token, ")") && levels.length > 1) levels.pop();
    if (token.kind !== "word" && token.kind !== "name") continue;
    const word = token.text.toUpperCase();
    const level = levels.at(-1)!;
    if (wordOf(token) === "SELECT") level.selects = true;
    if (wordOf(token) === "WITH") level.queries = startsQueries(tokens, at, level);
    else if (READS.has(wordOf(token)) || wordOf(token) === "FROM") level.queries = false;
    if (wordOf(token) === "FROM") level.tables = wordOf(tokens[at - 1]) !== "DISTINCT";
    else if (BEHIND_TABLES.has(wordOf(token))) [level.tables, level.groups] = [false, false];
    if (wordOf(token) === "BY" && wordOf(tokens[at - 1]) === "GROUP") level.groups = true;
    if (OBJECT_TYPES.has(word) && (levels.some(({ typed }) => typed) || isTypePlace(tokens, at, levels))) {
      return `converts a value to ${word}`;
    }
    if (WRITES.has(wordOf(token)) && isSign(tokens[at - 1], "(")) return `holds a statement with ${word} in it`;
    const clause = NO_READS.find((words) => words.every((each, next) => wordOf(tokens[at + next]) === each));
    if (clause !== undefined) return `holds ${clause.join(" ")}`;
    const form = refusedForm(tokens, at, { opener: level.opener, newer });
    if (form !== undefined) return form;
    const numbers = startsList(tokens, at) ? (COUNTS.get(wordOf(token)) ?? 0) : 0;
    if (tokens.slice(at + 1, at + 1 + numbers).some(({ kind }) => kind !== "literal")) {
      return `holds ${word} without the ${numbers === 1 ? "number" : `${numbers} numbers`} it takes there`;
    }
    const cast = levels.some(({ casts }) => casts);
    if (level.opener === "CAST" && wordOf(token) === "AS") {
      level.typed = true;
      if (endsValue(tokens, at - 1, newer)) level.casts = true;
    }
    if (!isSign(tokens[at + 1], "(") || cast || namesColumns(tokens, at, level)) continue;
    // A name in quotes and one behind a dot call a function too, and a cache's own is called like that.
    const own =
      token.kind === "word" &&
      !isSign(tokens[at - 1], ".") &&
      (names.has(word) || isInPlace(tokens, at, word, { levels, engine, newer }));
    // One engine has another function of this name, which takes a text and not a part of a date.
    if (!own || (word === "EXTRACT" && wordOf(tokens[at + 3]) !== "FROM")) return `calls ${shown(token.text)}`;
  }
  return undefined;
}

/**
 * Why a read-only connection to a server of `version` that reads with `engine` does not send `text`, or undefined for a
 * read and on any other connection.
 */
export function refuseWrite(
  readOnly: boolean,
  text: string,
  { version, engine }: { readonly version?: string | undefined; readonly engine?: Engine | undefined },
): string | undefined {
  if (!readOnly) return undefined;
  const typed = tokensOf(text);
  if (typed.length === 0) return NO_STATEMENT;
  const odd = typed.find(
    (token) => token.kind === "open" || token.kind === "apart" || (token.kind === "sign" && !SIGNS.has(token.text)),
  );
  if (odd !== undefined && "text" in odd) {
    return shownSentence(
      `This text holds a ${odd.text} this package cannot place, and ${READ_ONLY}. Nothing was sent.`,
    );
  }
  const tokens = withoutEscapes(typed);
  if (tokens === undefined) {
    return `This text holds a { this package cannot place, and ${READ_ONLY}. Nothing was sent.`;
  }
  const { at, reads } = readsRows(tokens);
  if (!reads) {
    const [first, lead] = [wordOf(tokens[behindBrackets(tokens, 0)]) ?? "This text", wordOf(tokens[at])];
    const what =
      at === behindBrackets(tokens, 0) ? first : `${first} ${lead === undefined ? "of this text" : `with ${lead}`}`;
    return shownSentence(
      `${shown(what)} is not a read this package knows, and ${READ_ONLY}: turn off Read-only in its settings to run it. Nothing was sent.`,
    );
  }
  const foreign = foreignIn(tokens, { version, engine: engineOf(text, engine, version) });
  return foreign === undefined
    ? undefined
    : shownSentence(
        `This text ${foreign}, which this package does not know as a read, and ${READ_ONLY}. Nothing was sent.`,
      );
}
