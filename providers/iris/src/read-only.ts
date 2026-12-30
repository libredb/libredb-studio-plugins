/**
 * What a read is, and the gate of a read-only connection. The server has no read-only mode that would hold for one
 * request, so its own refusal is what the account may do, and this gate stands in front of it: a text passes only when
 * each part of it is known to read.
 *
 * The same rule says which text may be sent a second time (second.ts), on a connection that may write too.
 *
 * It cannot see what a view, a computed column or a table defined over a query of its own runs.
 */
import { refusedBeforeSend } from "./errors";
import { ESCAPED_FUNCTIONS, READING_FUNCTIONS, READING_WITH_SCHEMA, RESERVED_WORDS, TYPES } from "./functions";
import type { Statement, Token } from "./statement";

const FUNCTIONS: ReadonlySet<string> = new Set(READING_FUNCTIONS);
const ESCAPED: ReadonlySet<string> = new Set(ESCAPED_FUNCTIONS);
const GRAMMAR: ReadonlySet<string> = new Set(RESERVED_WORDS);
const TYPE_NAMES: ReadonlySet<string> = new Set(TYPES);
const WRITES: ReadonlySet<string> = new Set([
  "ALTER",
  "CREATE",
  "DELETE",
  "DROP",
  "GRANT",
  "INSERT",
  "INTO",
  "REVOKE",
  "UPDATE",
]);

const END = " Nothing was sent.";
const NOT_A_READ =
  "This connection is read-only, and only SELECT, WITH in front of a SELECT, and EXPLAIN of one of them read.";
const RUNS_IT = "EXPLAIN with STAT runs the statement, so it is no read.";
const WRITE_WITHIN = "This connection is read-only, and the text holds INTO, FOR UPDATE or a word that writes.";
const RUNS_CODE = "This connection is read-only, and $$ runs code of the server.";
const LETTER =
  "This connection is read-only, and outside quotes the text holds a letter outside ASCII. Put the name in double quotes.";
const UNKNOWN_FUNCTION =
  "This connection is read-only, and the text calls a function this package does not know as one that only reads: a stored function may write. Take the call out, or run it on a connection that may write.";
const onlyEscaped = (name: string): string =>
  `This connection is read-only, and ${name}(...) may be a stored function. Write {fn ${name}(...)}, which is always the server's own.`;

const isWord = (token: Token | undefined, ...words: readonly string[]): boolean =>
  token?.kind === "word" && words.includes(token.text);
const isSign = (token: Token | undefined, ...signs: readonly string[]): boolean =>
  token?.kind === "sign" && signs.includes(token.text);

/** For each round bracket the place of its partner. One without a partner has the end of the text. */
export function partnersOf(tokens: readonly Token[]): ReadonlyMap<number, number> {
  const partners = new Map<number, number>();
  const open: number[] = [];
  for (const [at, token] of tokens.entries()) {
    if (isSign(token, "(")) {
      open.push(at);
      partners.set(at, tokens.length);
    } else if (isSign(token, ")")) {
      const from = open.pop();
      if (from !== undefined) partners.set(from, at).set(at, from);
    }
  }
  return partners;
}

export interface WithList {
  /** The place of the first token behind the list, which is what the names are for. */
  readonly behind: number;
  /** The places of the names in front of a list of columns, which a bracket follows and which call nothing. */
  readonly names: ReadonlySet<number>;
}

/** The list of a WITH whose word stands at `at`, or undefined for one that is written in no known way. */
export function withList(
  tokens: readonly Token[],
  partners: ReadonlyMap<number, number>,
  at: number,
): WithList | undefined {
  const behind = (open: number): number => (partners.get(open) ?? tokens.length) + 1;
  const names = new Set<number>();
  let next = at + 1;
  for (;;) {
    const name = tokens[next];
    if (name?.kind !== "word" && name?.kind !== "name") return undefined;
    if (isSign(tokens[next + 1], "(")) {
      names.add(next);
      next = behind(next + 1);
    } else next++;
    if (!isWord(tokens[next], "AS") || !isSign(tokens[next + 1], "(")) return undefined;
    next = behind(next + 1);
    if (!isSign(tokens[next], ",")) return { behind: next, names };
    next++;
  }
}

/** The places of JSON_TABLE and its COLUMNS. No call of a function has that word behind a string. */
function columnLists(tokens: readonly Token[], partners: ReadonlyMap<number, number>): Set<number> {
  const lists = new Set<number>();
  for (const [at, token] of tokens.entries()) {
    if (!isWord(token, "JSON_TABLE") || !isSign(tokens[at + 1], "(")) continue;
    const end = partners.get(at + 1) ?? tokens.length;
    for (let place = at + 2; place < end; place++) {
      if (!isSign(tokens[place], "(")) continue;
      if (isWord(tokens[place - 1], "COLUMNS") && tokens[place - 2]?.kind === "string") lists.add(at).add(place - 1);
      // What stands in a bracket within is not the call's own.
      place = partners.get(place) ?? end;
    }
  }
  return lists;
}

/** Whether the OVER at `at` stands behind the call of a function, so it opens a window. */
function opensWindow(tokens: readonly Token[], partners: ReadonlyMap<number, number>, at: number): boolean {
  if (isWord(tokens[at - 1], "NULLS")) return true;
  const open = isSign(tokens[at - 1], ")") ? partners.get(at - 1) : undefined;
  const name = open === undefined ? undefined : tokens[open - 1];
  return name?.kind === "word" && FUNCTIONS.has(name.text);
}

/** One round bracket, or the text around them all, on the way through a statement. */
interface Level {
  /** Whether a SELECT stands in it, so a FROM in it is the one of that SELECT and not a TRIM's. */
  selects: boolean;
  /** Whether its FROM names tables, and whether the next name may be one. */
  from: boolean;
  table: boolean;
}

/**
 * The places of the brackets behind a name that stands for a table. Such a name is a query somebody stored, also where
 * the server has a function of the name. ORDER, LIMIT and OFFSET may each be the name of a table, so they end no FROM.
 */
function tableBrackets(tokens: readonly Token[], known: ReadonlySet<number>): ReadonlySet<number> {
  const places = new Set<number>();
  let level: Level = { selects: false, from: false, table: false };
  const around: Level[] = [];
  for (const [at, token] of tokens.entries()) {
    if (isSign(token, "(")) {
      if (level.table) places.add(at);
      around.push(level);
      const within = level.table && !known.has(at - 1);
      level = { selects: false, from: within, table: within };
    } else if (isSign(token, ")")) level = around.pop() ?? level;
    else if (isSign(token, ",")) level.table = level.from;
    else if (isSign(tokens[at - 1], ".", "->")) continue;
    else if (isWord(token, "SELECT")) level = { selects: true, from: false, table: false };
    else if (isWord(token, "FROM")) level.from = level.table = level.from || level.selects;
    else if (isWord(token, "JOIN")) level.table = level.from;
    else if (isWord(token, "ON", "USING")) level.table = false;
    else if (isWord(token, "WHERE", "GROUP", "HAVING") || (isWord(token, "ORDER") && isWord(tokens[at + 1], "BY"))) {
      level.from = level.table = false;
    }
  }
  return places;
}

interface Surroundings {
  readonly tokens: readonly Token[];
  readonly partners: ReadonlyMap<number, number>;
  /** The places of words a bracket follows and which call nothing. */
  readonly known: ReadonlySet<number>;
  readonly tables: ReadonlySet<number>;
}

/** Why the bracket at `at` may call something else than a function that reads, or undefined where it does not. */
function whyNoCall({ tokens, partners, known, tables }: Surroundings, at: number): string | undefined {
  const before = tokens[at - 1];
  if (before === undefined || before.kind === "sign" || before.kind === "number" || known.has(at - 1)) return undefined;
  if (before.kind !== "word") return UNKNOWN_FUNCTION;
  const unless = (reads: boolean): string | undefined => (reads ? undefined : UNKNOWN_FUNCTION);
  if (tables.has(at)) return unless(GRAMMAR.has(before.text));
  if (isSign(tokens[at - 2], ".", "->")) {
    return unless(isSign(tokens[at - 2], ".") && `${tokens[at - 3]?.text}.${before.text}` === READING_WITH_SCHEMA);
  }
  if (FUNCTIONS.has(before.text) || GRAMMAR.has(before.text)) return undefined;
  if (ESCAPED.has(before.text)) {
    return isWord(tokens[at - 2], "FN") && isSign(tokens[at - 3], "{") ? undefined : onlyEscaped(before.text);
  }
  if (before.text === "OVER") return unless(opensWindow(tokens, partners, at - 1));
  return unless(TYPE_NAMES.has(before.text) && isWord(tokens[at - 2], "AS"));
}

/** Why `statement` is not known to be a read, or undefined for one that is. */
export function whyNoRead({ tokens, foreign }: Statement): string | undefined {
  let at = 0;
  if (isWord(tokens[at], "EXPLAIN")) {
    at++;
    if (isWord(tokens[at], "ALT")) at++;
    if (isWord(tokens[at], "STAT")) return RUNS_IT;
  }
  while (isSign(tokens[at], "(")) at++;
  const partners = partnersOf(tokens);
  const known = columnLists(tokens, partners);
  if (isWord(tokens[at], "WITH")) {
    const list = withList(tokens, partners, at);
    if (list === undefined) return NOT_A_READ;
    for (const name of list.names) known.add(name);
    at = list.behind;
    while (isSign(tokens[at], "(")) at++;
  }
  if (!isWord(tokens[at], "SELECT")) return NOT_A_READ;
  if (foreign) return LETTER;
  const surroundings = { tokens, partners, known, tables: tableBrackets(tokens, known) };
  for (const [place, token] of tokens.entries()) {
    if (token.kind === "word") {
      if (token.text.includes("$$")) return RUNS_CODE;
      // A name behind a dot is a column, whatever its word.
      if (!isSign(tokens[place - 1], ".", "->") && WRITES.has(token.text)) return WRITE_WITHIN;
      if (token.text === "FOR" && isWord(tokens[place + 1], "UPDATE", "SHARE")) return WRITE_WITHIN;
    } else if (isSign(token, "(")) {
      const reason = whyNoCall(surroundings, place);
      if (reason !== undefined) return reason;
    }
  }
  return undefined;
}

/**
 * Holds one statement to the connection's read-only mode.
 *
 * @throws {IrisError} `refused-before-send` on a read-only connection, for a statement that is not known to be a read.
 */
export function refuseWrite(statement: Statement, { readOnly }: { readonly readOnly: boolean }): void {
  if (!readOnly) return;
  const reason = whyNoRead(statement);
  if (reason !== undefined) throw refusedBeforeSend(`${reason}${END}`);
}
