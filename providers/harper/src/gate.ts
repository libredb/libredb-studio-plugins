/**
 * What a statement is, read from its own parts before anything is sent, and the refusal of every form Harper's SQL does
 * not have. Harper answers several of those as if they were something else: a second statement is dropped, a function it
 * does not know is its argument, `LIMIT 0` is every row, and an INSERT without its columns is never answered. So the
 * gate lets pass what the documentation lists and what was seen to work, and names the rest.
 */
import { type Backwards, backwardsOf, refuseMisread, refuseQuoteInside } from "./conditions";
import { uncomparedIn } from "./compared";
import { refusedBeforeSend } from "./errors";
import { BEFORE_BRACKET, FUNCTIONS } from "./functions";
import { type Ordering, namesInAnswer, orderingOf, partsOf } from "./order";
import { refuseMixedSides, type Side } from "./self-join";
import { shownSentence } from "./shown";
import { refuseOn } from "./terms";
import { inBackticks, isName, isSign, type Reading, STANDS_FOR_VALUE, type Token, wordOf } from "./texts";
import { type Write, writeOf } from "./writes";

export type Kind = "select" | "insert" | "update" | "delete";

export interface Table {
  readonly database?: string;
  readonly table: string;
}

/** The columns of a table of a join that Harper can go by to its rows, where they have an index. */
export interface Path {
  /** Those that its own ON compares with a table in front of it. */
  readonly on: readonly string[];
  /** Those that the WHERE compares with a value. */
  readonly where: readonly string[];
  /** Whether it is the table of a LEFT JOIN, whose rows no WHERE is asked for. */
  readonly isLeft: boolean;
}

export interface Verdict extends Ordering {
  readonly kind: Kind;
  /** The tables a SELECT reads, as it names them. */
  readonly tables: readonly Table[];
  /** Whether a SELECT says itself how many rows it answers. */
  readonly bounded: boolean;
  /** The columns a SELECT names, by the name each has in its answer. One that is computed has a name only with AS. */
  readonly names?: readonly string[];
  /** How many columns a SELECT names, where it does not ask for all of them. */
  readonly columns?: number;
  /** Whether the list of a SELECT has a MIN or a MAX. */
  readonly extremes?: true;
  /** What of a SELECT was not compared with another database, as its result names it. */
  readonly uncompared?: readonly string[];
  /** Whether null can stand twice among the groups or the distinct rows of a SELECT. */
  readonly splitsNull?: true;
  /** Whether a HAVING or a LIMIT can leave out one of the two groups for null. */
  readonly cutsNull?: true;
  /** Whether a MIN or a MAX of a SELECT can pass over a 0: it has no WHERE, or is one of a join. */
  readonly passesZero?: true;
  /** What such a join with a WHERE can go by, for each of its tables. */
  readonly paths?: readonly Path[];
  /** The one column that every MIN and MAX of such a SELECT reads. If it is the key, it holds no null. */
  readonly extremeOf?: string;
  /** Whether a SELECT leaves out rows itself, with an OFFSET. */
  readonly skips?: true;
  /** For a SELECT of plain columns of one table, with at most a LIMIT behind it. */
  readonly plain?: Plain;
  /** For a SELECT that Harper misreads if the column it orders by is the key. */
  readonly backwards?: Backwards;
  /** What an UPDATE or a DELETE compares. */
  readonly write?: Write;
}

export interface Plain extends Table {
  /** The last token in front of the LIMIT, or of the statement. */
  readonly last: Token;
  /** The LIMIT as it is written. */
  readonly limit?: string;
}

const KINDS: ReadonlySet<string> = new Set(["select", "insert", "update", "delete"]);
/** The words that begin a statement of another kind, or a second one, and are no name without backticks. */
const NOT_INSIDE = "search insert update delete create interval new remove semi anti _";
/**
 * The words that Harper's parser knows as its own and takes for a name all the same where one is missing. It then may
 * pass over what stands behind them, the WHERE of a DELETE too, so each is sent only in its own place.
 */
const TAKEN_FOR_NAMES =
  "absolute action add after before call cascade content continue default deleted exec execute first go ignore inserted instead last left limit matched next nulls off option order output path plan prior read relative restore restrict right show source target temp temporary tran transaction value values view work";
const NOT_BARE: ReadonlySet<string> = new Set(`${NOT_INSIDE} ${TAKEN_FOR_NAMES}`.split(" "));
/**
 * Four more of them that are names of their own where a name may stand, but not as one that is given without AS. The
 * parser hands them on in lower case, so in another one they would name another table or column.
 */
const NAMES_TOO: ReadonlySet<string> = new Set(["close", "key", "open", "separator"]);
/** What such a word stands before, or behind, in its own place. */
const BEFORE: Readonly<Record<string, RegExp>> = Object.freeze({
  left: /^(?:join|outer|inner)$/,
  right: /^(?:join|outer|inner)$/,
  order: /^by$/,
  nulls: /^(?:first|last)$/,
});
const BEHIND: Readonly<Record<string, RegExp>> = Object.freeze({ first: /^nulls$/, last: /^nulls$/, next: /^fetch$/ });
/** The words a SELECT may begin with that make something else of its rows than a table. */
const OTHER_ROWS: ReadonlySet<string> = new Set([
  "row",
  "column",
  "columns",
  "matrix",
  "textstring",
  "index",
  "recordset",
]);
/** The words a value may stand behind. */
const BEFORE_VALUE: ReadonlySet<string> = new Set(
  "all and between by case distinct else escape fetch glob having is like limit next not offset on or regexp select then top unique when where".split(
    " ",
  ),
);
/** The words a name may stand behind beside those. */
const BEFORE_NAME: ReadonlySet<string> = new Set(["as", "from", "in", "join", "set", "using"]);
/** The words that begin a part of a SELECT behind its tables. */
const ENDS_TABLES: ReadonlySet<string> = new Set(["where", "group", "having", "order", "limit", "offset"]);
/** The words that stand behind the name of a table and are none given to it. */
const BEHIND_TABLE =
  /^(?:cross|full|group|having|inner|join|left|limit|natural|offset|on|order|outer|right|using|where)$/;
/** The types of a CAST that take a length. */
const SIZED = /^(?:n?varchar|char|decimal|numeric|float)$/;
/** The words in front of a number of rows. */
const BOUNDS: ReadonlySet<string> = new Set(["limit", "offset", "fetch", "next", "top"]);

const FOUR_KINDS = "Harper's SQL has SELECT, INSERT, UPDATE and DELETE.";
const READS_NOTHING = "The SELECT names nothing to read.";
const NO_ROWS = "Harper reads a limit of 0 as no limit and answers every row.";
const ONE_SELECT = "Harper's SQL takes no SELECT inside another statement and no UNION.";
const NO_INTO = "SELECT ... INTO is not sent.";
const INSERT_FORM =
  "Write an INSERT as INSERT INTO table (columns) VALUES (values). Harper does not answer other forms.";
const DELETE_FORM = "Write a DELETE as DELETE FROM table, with a WHERE behind it or nothing.";
const UPDATE_FORM = "Write an UPDATE as UPDATE table SET column = value, with a WHERE behind it or nothing.";
const OF_A_SELECT = "ORDER BY and the joins belong to a SELECT. No other statement of Harper takes them.";
const LIMIT_PLACE = "A LIMIT ends a SELECT, alone or with an OFFSET behind it. No other statement of Harper takes one.";
const USING_FORM = "Write the columns of a USING by name: USING (id).";
const NULLS_PLACE = "Write NULLS FIRST or NULLS LAST behind ASC or DESC.";
const TABLE_NAME = "Behind FROM and JOIN stands the name of a table, without quotes or brackets around it.";
const WITHOUT_TABLE =
  "In a join, Harper can read a column without its table from the wrong one. Write the table in front of each column, as in dog.name.";
const TWO_PARTS = "A table is written as database.table.";
const EXPONENT =
  "This package sends a number closer to zero than 0.000001, or as large as 1.0e21, to Harper 5.4 and newer alone.";
const BRACKETS = "The brackets of the text do not close each other.";
const NO_SCHEMA = "Harper has no INFORMATION_SCHEMA. The tree shows its databases and tables.";

const TYPE_FIRST = "Write CONVERT(type, value), with a name for the type.";
const NO_DATEDIFF = "Harper works out no DATEDIFF. Write DATE_DIFF(to, from, 'day'), which takes the later date first.";
const NUMBER_PLACE = "A number stands where Harper's SQL has none, and Harper would pass over what follows it.";

/** Whether a value or a name may begin behind `before`, and so whether none ends there. */
const beginsBehind = (before: Token, words: readonly ReadonlySet<string>[]): boolean =>
  before.kind === "sign" ? before.value !== ")" : words.some((each) => each.has(wordOf(before)));

/** Whether a value, a name or a bracket ends with `token`, so that another part of the statement may follow. */
const isOperand = (token: Token | undefined): boolean =>
  token !== undefined && !beginsBehind(token, [BEFORE_VALUE, BEFORE_NAME]);

/** Whether names alone stand in the brackets behind the USING at `at`, or no bracket. */
function joinsByNames(tokens: readonly Token[], at: number): boolean {
  if (!isSign(tokens[at + 1], "(")) return isName(tokens[at + 1]);
  let next = at + 2;
  while (isName(tokens[next]) && isSign(tokens[next + 1], ",")) next += 2;
  return isName(tokens[next]) && isSign(tokens[next + 1], ")");
}

/** Whether the word at `at` stands where SQL has it. */
function isInPlace(tokens: readonly Token[], at: number, word: string): boolean {
  const [before, behind] = [wordOf(tokens[at - 1]), wordOf(tokens[at + 1])];
  if (word === "limit") {
    if (!isOperand(tokens[at - 1])) return false;
    const more = tokens.slice(at + 2);
    const isLast =
      more.length === 0 || (more.length === 2 && wordOf(more[0]) === "offset" && more[1]?.kind === "number");
    if (tokens[at + 1]?.kind !== "number") return false;
    if (!isLast || wordOf(tokens[0]) !== "select") throw refusedBeforeSend(LIMIT_PLACE);
    return true;
  }
  if (word === "nulls" && !/^(?:asc|desc)$/.test(before)) throw refusedBeforeSend(NULLS_PLACE);
  if (BEHIND[word]?.test(before) === true) return true;
  if (BEFORE[word]?.test(behind) !== true || !isOperand(tokens[at - 1])) return false;
  if (wordOf(tokens[0]) !== "select") throw refusedBeforeSend(OF_A_SELECT);
  // Behind the list of a SELECT without a FROM the word would be the name of its last column.
  const from = word === "left" || word === "right" ? tokens.findIndex((token) => wordOf(token) === "from") : 0;
  return from !== -1 && from < at;
}

/** @throws The refusal of a part that Harper would take for something else where it stands. */
function refusePlace(tokens: readonly Token[], at: number): void {
  const [before, token] = [tokens[at - 1], tokens[at] as Token];
  if (before === undefined) return;
  if (token.kind === "number") {
    const isForName = isSign(before, "(") && wordOf(tokens[at - 2]) === "convert";
    if (isForName || isSign(before, ".") || !beginsBehind(before, [BEFORE_VALUE])) {
      throw refusedBeforeSend(NUMBER_PLACE);
    }
    return;
  }
  const word = wordOf(token);
  if (word === "using" && !joinsByNames(tokens, at)) throw refusedBeforeSend(USING_FORM);
  const isMisread =
    (at === 1 && OTHER_ROWS.has(word)) ||
    (NAMES_TOO.has(word) && (token.value !== word || !beginsBehind(before, [BEFORE_VALUE, BEFORE_NAME]))) ||
    (NOT_BARE.has(word) && !isInPlace(tokens, at, word));
  if (isMisread) throw refusedBeforeSend(inBackticks(token.value));
}

/** Holds the first argument of a CONVERT at `at` to the name of a type and a comma. */
function refuseTypeFirst(tokens: readonly Token[], at: number): void {
  if (wordOf(tokens[at]) !== "convert" || !isSign(tokens[at + 1], "(")) return;
  const first = tokens[at + 2];
  // A number is refused by its place.
  if (first?.kind === "number") return;
  const isNamed = isName(first) && !NAMES_TOO.has(wordOf(first));
  if (!isNamed || !isSign(tokens[at + 3], ",")) throw refusedBeforeSend(TYPE_FIRST);
}

/** Whether the type of a CAST with its length stands at `at`: the one name behind AS that has a bracket. */
function isSizedType(tokens: readonly Token[], at: number): boolean {
  if (!SIZED.test(wordOf(tokens[at])) || wordOf(tokens[at - 1]) !== "as") return false;
  const closes = isSign(tokens[at + 3], ",") ? at + 5 : at + 3;
  return (
    tokens[at + 2]?.kind === "number" &&
    tokens[closes - 1]?.kind === "number" &&
    isSign(tokens[closes], ")") &&
    isSign(tokens[closes + 1], ")")
  );
}

/** The name in front of a bracket, where it is no function this package sends and no word that may stand there. */
function refuseUnknown(tokens: readonly Token[], at: number): void {
  const token = tokens[at];
  if (!isName(token) || !isSign(tokens[at + 1], "(")) return;
  const word = wordOf(token);
  if (!isSign(tokens[at - 1], ".") && (FUNCTIONS.has(word) || BEFORE_BRACKET.has(word))) return;
  if (isSizedType(tokens, at)) return;
  const name = (token as Token).value.slice(0, 80);
  if (word === "from" || word === "join") throw refusedBeforeSend(TABLE_NAME);
  if (word === "exists") throw refusedBeforeSend(ONE_SELECT);
  if (word === "datediff") throw refusedBeforeSend(NO_DATEDIFF);
  throw refusedBeforeSend(
    shownSentence(
      `${name} is not a function this package knows, and Harper answers an unknown one with its argument. The package's document lists them.`,
    ),
  );
}

/** The table whose name begins at `at`, and the place behind it. */
function tableAt(tokens: readonly Token[], at: number): { readonly table: Table; readonly behind: number } {
  const [first, dot, second, more] = tokens.slice(at, at + 4);
  if (!isName(first)) throw refusedBeforeSend(TABLE_NAME);
  if (!isSign(dot, ".")) return { table: { table: (first as Token).value }, behind: at + 1 };
  if (!isName(second) || isSign(more, ".")) throw refusedBeforeSend(TWO_PARTS);
  const [database, table] = [(first as Token).value, (second as Token).value];
  if (database.toLowerCase() === "information_schema") throw refusedBeforeSend(NO_SCHEMA);
  return { table: { database, table }, behind: at + 3 };
}

/**
 * The place of the VALUES of an INSERT, whose columns stand in brackets in front of it: the only two brackets of a
 * statement that stand behind a name without calling a function.
 */
function insertHead(tokens: readonly Token[]): number {
  if (wordOf(tokens[1]) !== "into") throw refusedBeforeSend(INSERT_FORM);
  const { behind } = tableAt(tokens, 2);
  const closes = isSign(tokens[behind], "(") ? tokens.findIndex((token) => isSign(token, ")")) : -1;
  const columns = tokens.slice(behind + 1, closes);
  const areColumns =
    columns.length % 2 === 1 && columns.every((token, at) => (at % 2 ? isSign(token, ",") : isName(token)));
  const isValues = /^values?$/.test(wordOf(tokens[closes + 1])) && isSign(tokens[closes + 2], "(");
  if (closes === -1 || !areColumns || !isValues) throw refusedBeforeSend(INSERT_FORM);
  return closes + 1;
}

/**
 * The table of a DELETE or an UPDATE and the place behind its name, or undefined for another statement. Both have one
 * form each, so that no word stands between the table and what is done with it.
 */
function headOf(tokens: readonly Token[], kind: string): ReturnType<typeof tableAt> | undefined {
  if (kind === "delete") {
    if (wordOf(tokens[1]) !== "from") throw refusedBeforeSend(DELETE_FORM);
    const head = tableAt(tokens, 2);
    if (head.behind < tokens.length && wordOf(tokens[head.behind]) !== "where") throw refusedBeforeSend(DELETE_FORM);
    return head;
  }
  if (kind !== "update") return undefined;
  const head = tableAt(tokens, 1);
  if (wordOf(tokens[head.behind]) !== "set") throw refusedBeforeSend(UPDATE_FORM);
  return head;
}

/** The name that the columns of a table stand behind: the one given to it at `at`, or its own. A bare table is of `data`. */
function sideAt(tokens: readonly Token[], at: number, { database = "data", table }: Table): Side {
  const given = tokens[wordOf(tokens[at]) === "as" ? at + 1 : at];
  const isGiven = isName(given) && !BEHIND_TABLE.test(wordOf(given));
  return { name: isGiven ? (given as Token).value : table, at: at - 1, table: JSON.stringify([database, table]) };
}

/** Reads the tables behind FROM and JOIN, and every comma that stands between two of them, and their sides. */
function tablesOf(tokens: readonly Token[]): { readonly tables: readonly Table[]; readonly sides: readonly Side[] } {
  const tables: Table[] = [];
  const sides: Side[] = [];
  let depth = 0;
  let among = false;
  for (let at = 1; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (isSign(token, "(")) depth += 1;
    else if (isSign(token, ")")) depth -= 1;
    if (depth > 0) continue;
    const word = wordOf(token);
    if (among && ENDS_TABLES.has(word)) break;
    if (word === "from") among = true;
    if (word === "from" || word === "join" || (among && isSign(token, ","))) {
      const { table, behind } = tableAt(tokens, at + 1);
      if (isSign(tokens[behind], "(")) throw refusedBeforeSend(TABLE_NAME);
      tables.push(table);
      sides.push(sideAt(tokens, behind, table));
      at = behind - 1;
    }
  }
  return { tables, sides };
}

/**
 * @throws The refusal of a column without its table where a SELECT reads more than one: Harper then reads it at its
 * place in the first of them.
 */
function refuseWithoutTable(tokens: readonly Token[], start: number, list: readonly (readonly Token[])[]): void {
  const named = namesInAnswer(list);
  let depth = 0;
  let part = "select";
  for (let at = start; at < tokens.length; at += 1) {
    const [before, token, behind] = [tokens[at - 1] as Token, tokens[at] as Token, tokens[at + 1]];
    const word = wordOf(token);
    depth += Number(isSign(token, "(")) - Number(isSign(token, ")"));
    if (depth === 0 && (word === "from" || word === "on" || ENDS_TABLES.has(word))) part = word;
    // A comma behind an ON has another table behind it.
    if (depth === 0 && (word === "join" || (part === "on" && isSign(token, ",")))) part = "from";
    // The columns of a USING are of both tables.
    if (word === "using" && isSign(behind, "(")) while (!isSign(tokens[at], ")")) at += 1;
    const begins = at === start || beginsBehind(before, [BEFORE_VALUE]);
    const isPart = isSign(before, ".") || isSign(behind, ".") || isSign(behind, "(");
    const isWord = STANDS_FOR_VALUE.test(word) || BEFORE_VALUE.has(word);
    const isType = isSign(before, "(") && wordOf(tokens[at - 2]) === "convert";
    if (!isName(token) || !begins || isPart || isWord || isType || (part === "from" && depth === 0)) continue;
    const isAlone =
      behind === undefined || isSign(behind, ",") || /^(?:asc|desc|limit|offset|fetch)$/.test(wordOf(behind));
    if (part === "order" && depth === 0 && isAlone && named.has(token.value)) continue;
    throw refusedBeforeSend(WITHOUT_TABLE);
  }
}

/** The number of rows a word at `at` asks for. */
function boundAt(tokens: readonly Token[], at: number): Token | undefined {
  if (!BOUNDS.has(wordOf(tokens[at]))) return undefined;
  const bound = isSign(tokens[at + 1], "(") ? tokens[at + 2] : tokens[at + 1];
  return bound?.kind === "number" ? bound : undefined;
}

function isBounded(tokens: readonly Token[]): boolean {
  let bounded = false;
  for (const at of tokens.keys()) {
    const bound = boundAt(tokens, at);
    if (bound === undefined) continue;
    // Harper leaves out the part of a number behind its point.
    if (Number(bound.value) < 1 && wordOf(tokens[at]) !== "offset") throw refusedBeforeSend(NO_ROWS);
    bounded = true;
  }
  return bounded;
}

/** Where what a SELECT reads begins, behind DISTINCT and TOP. */
function listStart(tokens: readonly Token[]): number {
  let at = /^(?:all|distinct|unique)$/.test(wordOf(tokens[1])) ? 2 : 1;
  if (wordOf(tokens[at]) === "top") {
    at += isSign(tokens[at + 1], "(") ? 4 : 2;
    if (wordOf(tokens[at]) === "percent") at += 1;
  }
  return at;
}

/** The columns that the list of a SELECT names. */
const namesOf = (list: readonly (readonly Token[])[]): readonly string[] =>
  list.flatMap((part) => {
    const [before, last] = part.length > 1 ? part.slice(-2) : [undefined, part[0]];
    const isNamed =
      before === undefined ? !STANDS_FOR_VALUE.test(wordOf(last)) : isSign(before, ".") || wordOf(before) === "as";
    return isNamed && last !== undefined && isName(last) ? [last.value] : [];
  });

/** Whether the token at `at` of a part of a SELECT calls a MIN or a MAX. */
const isExtreme = (token: Token, at: number, part: readonly Token[]): boolean =>
  /^(?:min|max)$/.test(wordOf(token)) && isSign(part[at + 1], "(");

/** The column that every MIN and MAX of the statement reads, where it is one and nothing stands beside it. */
function extremeColumnOf(tokens: readonly Token[]): string | undefined {
  const columns = new Set<string | undefined>();
  for (const at of tokens.keys()) {
    if (!isExtreme(tokens[at] as Token, at, tokens)) continue;
    let last = at + 2;
    while (isName(tokens[last]) && isSign(tokens[last + 1], ".")) last += 2;
    columns.add(isName(tokens[last]) && isSign(tokens[last + 1], ")") ? tokens[last]?.value : undefined);
  }
  const [column, ...more] = columns;
  return more.length === 0 ? column : undefined;
}

/** The words behind the WHERE of a SELECT. */
const ENDS_WHERE = /^(?:group|having|order|limit|offset)$/;

/** What Harper can go by to the rows of each table of a join with a WHERE. */
function pathsOf(tokens: readonly Token[], sides: readonly Side[]): readonly Path[] {
  const paths = sides.map(({ at }) => ({
    on: [] as string[],
    where: [] as string[],
    isLeft: isLeftJoined(tokens, at),
  }));
  let [part, joined, isPlain] = ["", 0, true];
  for (const [at, token] of tokens.entries()) {
    const before = tokens[at - 1];
    const word = isSign(before, ".") ? "" : wordOf(token);
    if (/^(?:join|on|where)$/.test(word) || ENDS_WHERE.test(word)) part = word;
    while ((sides[joined + 1]?.at ?? at) < at) joined += 1;
    const isTerm = part === "where" && /^(?:and|where)$/.test(wordOf(before));
    // Beside an OR, and for a term in brackets or behind a NOT, Harper goes by no index.
    if (part === "where" && (word === "or" || (isTerm && (word === "not" || isSign(token, "("))))) isPlain = false;
    const place = sides.findIndex(({ name }) => name === token.value);
    const [point, column, sign, value, further] = tokens.slice(at + 1, at + 6);
    if (place === -1 || !isName(token) || !isSign(point, ".") || column === undefined) continue;
    const isPair = (isSign(sign, "=") && isSign(further, ".")) || (isSign(before, "=") && isSign(tokens[at - 3], "."));
    if (part === "on" && isPair && place === joined) paths[place]?.on.push(column.value);
    const isCompared = sign?.kind === "sign" && /^(?:[<>]=?|=)$/.test(sign.value);
    const isBound = (isCompared || wordOf(sign) === "between") && /^(?:number|text)$/.test(value?.kind ?? "");
    if (isTerm && (isBound || wordOf(sign) === "in")) paths[place]?.where.push(column.value);
  }
  return isPlain ? paths : paths.map(({ on, isLeft }) => ({ on, where: [], isLeft }));
}

/** Whether the table whose last word stands at `at` is the one of a LEFT JOIN. */
function isLeftJoined(tokens: readonly Token[], at: number): boolean {
  let join = at;
  while (join > 0 && !/^(?:from|join)$/.test(wordOf(tokens[join]))) join -= 1;
  return wordOf(tokens[join]) === "join" && /^(?:left|outer)$/.test(wordOf(tokens[join - 1]));
}

/** The place of a word of the statement, which a column of that name behind its table is not. */
const placeOf = (tokens: readonly Token[], word: string): number =>
  tokens.findIndex((token, at) => wordOf(token) === word && !isSign(tokens[at - 1], "."));

/** The parts of the GROUP BY of a SELECT. */
function groupsOf(tokens: readonly Token[]): readonly (readonly Token[])[] {
  const begin = placeOf(tokens, "group") + 2;
  const length = tokens.slice(begin).findIndex((token) => ENDS_TABLES.has(wordOf(token)));
  return partsOf(tokens.slice(begin, length === -1 ? undefined : begin + length));
}

/** Whether a part of a GROUP BY has a value of its own for null, as COALESCE(city, '-'): it makes one group of both. */
const isFilled = (part: readonly Token[]): boolean =>
  /^(?:coalesce|ifnull)$/.test(wordOf(part[0])) &&
  isSign(part.at(-1), ")") &&
  /^(?:number|text)$/.test(part.at(-2)?.kind ?? "") &&
  isSign(part.at(-3), ",");

/** A SELECT that names columns of one table and has nothing behind it but at most a LIMIT. */
function plainOf(tokens: readonly Token[], tables: readonly Table[]): Plain | undefined {
  const [table, ...more] = tables;
  const from = tokens.findIndex((token) => wordOf(token) === "from");
  const behind = from + (table?.database === undefined ? 2 : 4);
  const rest = tokens.slice(behind);
  const hasLimit = rest.length === 2 && wordOf(rest[0]) === "limit" && rest[1]?.kind === "number";
  if (table === undefined || more.length > 0 || (rest.length > 0 && !hasLimit)) return undefined;
  const list = tokens.slice(1, from);
  const isColumn = (token: Token): boolean =>
    isName(token) && !/^(?:all|distinct|top|unique|value)$/.test(wordOf(token));
  const areColumns =
    list.length % 2 === 1 && list.every((token, at) => (at % 2 ? isSign(token, ",") : isColumn(token)));
  if (!areColumns && !(list.length === 1 && isSign(list[0], "*"))) return undefined;
  const last = tokens[behind - 1] as Token;
  return { ...table, last, ...(hasLimit ? { limit: (rest[1] as Token).value } : {}) };
}

function refuseBrackets(tokens: readonly Token[]): void {
  let depth = 0;
  for (const token of tokens) {
    if (isSign(token, "(")) depth += 1;
    else if (isSign(token, ")")) depth -= 1;
    if (depth < 0) break;
  }
  if (depth !== 0) throw refusedBeforeSend(BRACKETS);
}

/** @throws The refusal of a number that is not sent to a server older than 5.4: JavaScript writes it with an exponent. */
function refuseExponent(tokens: readonly Token[]): void {
  if (tokens.some(({ kind, value }) => kind === "number" && String(Number(value)).includes("e"))) {
    throw refusedBeforeSend(EXPONENT);
  }
}

/**
 * What the statement is, for a server of 5.4 and newer or an older one.
 *
 * @throws The refusal of a statement that is not sent there.
 */
export function verdictOf({ tokens }: Reading, isBefore54 = false): Verdict {
  const kind = wordOf(tokens[0]);
  if (!KINDS.has(kind)) throw refusedBeforeSend(FOUR_KINDS);
  refuseBrackets(tokens);
  if (isBefore54) refuseExponent(tokens);
  if (tokens.slice(1).some((token) => /^(?:select|union)$/.test(wordOf(token)))) throw refusedBeforeSend(ONE_SELECT);
  const head = headOf(tokens, kind);
  const values = kind === "insert" ? insertHead(tokens) : undefined;
  for (const at of tokens.keys()) {
    if (wordOf(tokens[at]) === "into" && kind !== "insert") throw refusedBeforeSend(NO_INTO);
    if (at !== values) refusePlace(tokens, at);
    refuseTypeFirst(tokens, at);
    // The name of an INSERT's table stands before a bracket too.
    if (values === undefined || at > values) refuseUnknown(tokens, at);
  }
  if (head !== undefined) {
    const write = writeOf(tokens, head.table, head.behind, isBefore54);
    return { kind: kind as Kind, tables: [], bounded: false, write };
  }
  if (isBefore54) refuseQuoteInside(tokens);
  if (kind === "insert") return { kind, tables: [], bounded: false };
  refuseMisread(tokens, isBefore54);
  const first = tokens[listStart(tokens)];
  if (first === undefined || wordOf(first) === "from" || ENDS_TABLES.has(wordOf(first))) {
    throw refusedBeforeSend(READS_NOTHING);
  }
  const { tables, sides } = tablesOf(tokens);
  const bounded = isBounded(tokens);
  const plain = plainOf(tokens, tables);
  const from = tokens.findIndex((token) => wordOf(token) === "from");
  const list = partsOf(tokens.slice(listStart(tokens), from === -1 ? undefined : from));
  const ordering = orderingOf(tokens, list, tables.length > 1);
  if (tables.length > 1) refuseWithoutTable(tokens, listStart(tokens), list);
  if (isBefore54) refuseMixedSides(tokens, sides);
  const extremes = list.some((part) => part.some(isExtreme));
  refuseOn(tokens, sides);
  const uncompared = uncomparedIn(tokens, tables.length);
  const skips = ordering.whole === undefined && tokens.some((token) => wordOf(token) === "offset");
  const isOuter = tokens.some((token) => /^(?:left|right|full)$/.test(wordOf(token)));
  const splitsNull = isOuter && tokens.some((token) => /^(?:distinct|unique|group)$/.test(wordOf(token)));
  const has = (word: string) => placeOf(tokens, word) !== -1;
  const cutsNull = splitsNull && has("group") && !groupsOf(tokens).every(isFilled) && (bounded || has("having"));
  const passesZero = tokens.some(isExtreme) && (!has("where") || tables.length > 1);
  const extremeOf = passesZero && tables.length === 1 ? extremeColumnOf(tokens) : undefined;
  // Harper goes over every row for a RIGHT and a FULL JOIN.
  const isOneSided = tokens.some((token) => /^(?:right|full)$/.test(wordOf(token)));
  const paths = passesZero && has("where") && !isOneSided ? pathsOf(tokens, sides) : undefined;
  const backwards = tables.length === 1 ? backwardsOf(tokens) : undefined;
  return {
    kind: "select",
    tables,
    bounded,
    names: namesOf(list),
    ...(list.some((part) => isSign(part.at(-1), "*")) ? {} : { columns: list.length }),
    ...ordering,
    ...(extremes ? { extremes } : {}),
    ...(uncompared.length > 0 ? { uncompared } : {}),
    ...(splitsNull ? { splitsNull } : {}),
    ...(cutsNull ? { cutsNull } : {}),
    ...(passesZero ? { passesZero } : {}),
    ...(extremeOf === undefined ? {} : { extremeOf }),
    ...(paths === undefined ? {} : { paths }),
    ...(skips ? { skips } : {}),
    ...(plain === undefined ? {} : { plain }),
    ...(backwards === undefined ? {} : { backwards }),
  };
}
