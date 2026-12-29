/**
 * The read-only gate of the editor. While read-only mode holds, the package reads the statement itself and sends only
 * what it knows as a read, for a statement and for a plan of one alike.
 *
 * The rule is an allowlist: a sign, a first word or a called name the gate does not know is refused, never passed on.
 * A word of the grammar is one only where the grammar has it, since the server lets a function be named as most of them.
 */
import type { Dialect } from "./connection-options";
import { isLater, readsOf } from "./functions";
import { shownSentence } from "./shown";
import { isSign, NO_STATEMENT, type Token, tokensOf, wordOf } from "./statement";
import { isTableGrammar, TABLE_QUERIES, tablePlacesOf } from "./table-grammar";

/** The signs of the server's grammar; every other character in code is one the gate cannot place. */
const SIGNS: ReadonlySet<string> = new Set("(),.+-*/%=<>!|&[]?:");
/** The signs a pattern of the table model has beside them. */
const PATTERN_SIGNS: ReadonlySet<string> = new Set("^${}");
/** The longest part of a word a sentence repeats. */
const MAX_SHOWN = 80;

const READ_ONLY = "this connection is read-only";
const NOT_ASCII = `This text holds a letter outside ASCII where only a keyword or a name can stand, and ${READ_ONLY}. Write such a name in double quotes. Nothing was sent.`;
const INTO = `SELECT ... INTO writes, and ${READ_ONLY}. Leave the INTO out to read the rows, and write a node of that name in backticks. Nothing was sent.`;

const unplaced = (sign: string): string =>
  `This text holds a ${sign} this package cannot place, and ${READ_ONLY}. Nothing was sent.`;

const set = (words: string): ReadonlySet<string> => new Set(words.split(" "));

/** The first words that read, by whether a parenthesis may stand in front and an EXPLAIN explain them. */
const QUERIES: Readonly<Record<Dialect, ReadonlySet<string>>> = {
  tree: set("SELECT"),
  table: TABLE_QUERIES,
};
const LISTS: Readonly<Record<Dialect, ReadonlySet<string>>> = {
  tree: set("SHOW COUNT LIST"),
  table: set("SHOW COUNT LIST DESC DESCRIBE"),
};

/** The words of the tree model behind which an operand comes. */
const BEFORE_OPERAND = set("SELECT LAST WHERE HAVING AND OR NOT BETWEEN WHEN THEN ELSE CASE BY");
/** The words that no operand of a CASE holds outside brackets, unless the operand is another CASE. */
const ENDS_HEAD = set("CASE THEN ELSE END");
/** The words that stand behind an operand or the name of a path, with a parenthesis behind them. */
const BEHIND_OPERAND = set("WHERE AND OR IN CONTAINS BETWEEN WHEN THEN ELSE HAVING FILL");
/** How the rows of the tree model are grouped beside their time. */
const GROUPINGS = set("TAGS VARIATION CONDITION SESSION");
/** The words a clause of the tree model begins with. */
const CLAUSES = set("SELECT FROM WHERE GROUP ORDER HAVING FILL ALIGN LIMIT OFFSET");
/** The words that name no tag and are no value of one, at least on one version. */
const NO_NAMES = set("TIME TIMESTAMP NOW NULL ROOT");
/** The words that may stand behind the filter of a list of series. */
const BEHIND_FILTER = set("WHERE GROUP ORDER LIMIT OFFSET");
/** What stands behind two of them, since a series may be named as each and stand where a clause could. */
const BEHIND_CLAUSE: ReadonlyMap<string, string> = new Map([
  ["FROM", "ROOT"],
  ["GROUP", "BY"],
]);

const shown = (word: string): string => (word.length > MAX_SHOWN ? `${word.slice(0, MAX_SHOWN)}...` : word);

/** The place of the first token of `tokens` from `at` on that is no opening parenthesis. */
function behindBrackets(tokens: readonly Token[], at: number): number {
  let next = at;
  while (isSign(tokens[next], "(")) next += 1;
  return next;
}

/** The word a statement starts with that is no read, or undefined for a read. */
function otherStart(tokens: readonly Token[], dialect: Dialect): string | undefined {
  const at = dialect === "tree" ? 0 : behindBrackets(tokens, 0);
  const first = wordOf(tokens[at]) ?? "This text";
  if (QUERIES[dialect].has(first) || (at === 0 && LISTS[dialect].has(first))) return undefined;
  if (at > 0 || first !== "EXPLAIN") return first;
  let from = 1;
  if (wordOf(tokens[from]) === "ANALYZE") from += wordOf(tokens[from + 1]) === "VERBOSE" ? 2 : 1;
  // EXPLAIN (FORMAT JSON): no query starts like that.
  if (dialect === "table" && wordOf(tokens[from + 1]) === "FORMAT" && isSign(tokens[from + 3], ")")) from += 4;
  const inner = wordOf(tokens[dialect === "tree" ? from : behindBrackets(tokens, from)]);
  return inner !== undefined && QUERIES[dialect].has(inner) ? undefined : `EXPLAIN ${inner ?? "of this text"}`;
}

/** What the gate knows of a text before it reads it word by word, each by the place of a token. */
interface Places {
  /** Where the bracket that opens there is closed, and no more than 0 for one that stays open and any other token. */
  readonly ends: Int32Array;
  /** 1 for a bracket that holds a comma of its own. */
  readonly lists: Uint8Array;
  /** 1 for a CASE inside another one still open, with no bracket between them. */
  readonly inner: Uint8Array;
}

function placesOf(tokens: readonly Token[]): Places {
  const [ends, lists, inner] = [
    new Int32Array(tokens.length),
    new Uint8Array(tokens.length),
    new Uint8Array(tokens.length),
  ];
  /** The last bracket that is open, which holds the place of the one around it below 0 until it is closed. */
  let open = -1;
  /** How many CASEs are open behind that bracket, and how many were in front of each. */
  let cases = 0;
  const outer = new Int32Array(tokens.length);
  for (const [at, token] of tokens.entries()) {
    if (isSign(token, "(", "[")) {
      ends[at] = -1 - open;
      outer[at] = cases;
      [open, cases] = [at, 0];
    }
    if (isSign(token, ",")) {
      cases = 0;
      if (open >= 0) lists[open] = 1;
    }
    if (isSign(token, ")", "]") && open >= 0) {
      const around = -1 - ends[open]!;
      cases = outer[open]!;
      ends[open] = at;
      open = around;
    }
    const word = wordOf(token);
    if (word === "END" && cases > 0 && isBehindOperand(tokens, at)) cases -= 1;
    if (word === "CASE") {
      inner[at] = cases > 0 ? 1 : 0;
      cases += 1;
    }
  }
  return { ends, lists, inner };
}

/** Whether the token at `at` opens a bracket that is closed and holds no comma of its own. */
function isOneOperand({ ends, lists }: Places, at: number): boolean {
  return ends[at]! > 0 && lists[at] === 0;
}

/** The place behind the token at `at`, or behind all of what it opens. */
function behind({ ends }: Places, at: number): number {
  return Math.max(at, ends[at]!) + 1;
}

/**
 * Whether an operand of the tree model ends in front of `place`: a value, a name, a path or a closing sign. A star ends
 * one only among `paths`; anywhere else it may be a multiplication, which an operand follows.
 */
function isBehindOperand(tokens: readonly Token[], place: number, paths = false): boolean {
  // A NOT stands between an operand and its IN, and in front of an operand.
  const at = wordOf(tokens[place - 1]) === "NOT" ? place - 1 : place;
  const last = tokens[at - 1];
  if (last === undefined) return false;
  if (isSign(last, "*")) return paths;
  if (last.kind === "sign") return isSign(last, ")", "]");
  const word = wordOf(last);
  if (word === undefined || !BEFORE_OPERAND.has(word)) return true;
  // A word behind a point is a node of a path, whatever it is elsewhere, unless the point ends a number.
  const before = tokens[at - 3];
  const isNumber = before !== undefined && "text" in before && /^\d+$/.test(before.text);
  return isSign(tokens[at - 2], ".") && !isNumber;
}

/** Whether a THEN comes before a WHEN from `start` on, the rest of the condition a WHEN right behind its CASE begins. */
function hasThen(tokens: readonly Token[], start: number, places: Places): boolean {
  for (let at = start; at < tokens.length; at = behind(places, at)) {
    const word = wordOf(tokens[at]);
    if (word === "WHEN") return false;
    if (word === "THEN" && isBehindOperand(tokens, at)) return true;
  }
  return false;
}

/** Whether the CASE at `at` has a WHEN of its own. Inside another CASE that is still open the WHEN may be that one's. */
function hasWhen(tokens: readonly Token[], at: number, places: Places): boolean {
  if (places.inner[at] === 1 || !isOneOperand(places, at + 1)) return false;
  for (let next = at + 1; next < tokens.length; next = behind(places, next)) {
    const word = wordOf(tokens[next]);
    if (isSign(tokens[next], ")", ",") || (word !== undefined && ENDS_HEAD.has(word))) return false;
    if (word === "WHEN" && isBehindOperand(tokens, next)) return true;
  }
  return false;
}

/**
 * Whether the parenthesis at `at` holds the key of a tag that is compared with one value, and nothing more is asked. In
 * any other text the server reads TAGS as the name of a function.
 */
function isTagFilter(tokens: readonly Token[], at: number): boolean {
  const isPlain = (token: Token | undefined): boolean =>
    token !== undefined && token.kind !== "sign" && !NO_NAMES.has(wordOf(token) ?? "");
  if (!isPlain(tokens[at + 1]) || !isSign(tokens[at + 2], ")")) return false;
  const isEqual = isSign(tokens[at + 3], "=");
  if (!isEqual && wordOf(tokens[at + 3]) !== "CONTAINS") return false;
  const value = isEqual && isSign(tokens[at + 4], "=") ? at + 5 : at + 4;
  const next = tokens[value + 1];
  return isPlain(tokens[value]) && (next === undefined || BEHIND_FILTER.has(wordOf(next) ?? ""));
}

/** Whether the word at `at`, which a parenthesis follows, stands there as a word of the tree model's grammar. */
function isTreeGrammar(
  tokens: readonly Token[],
  at: number,
  word: string,
  { places, paths, isGrouping }: { readonly places: Places; readonly paths: boolean; readonly isGrouping: boolean },
): boolean {
  const last = wordOf(tokens[at - 1]);
  const isOne = isOneOperand(places, at + 1);
  if (word === "TIME") return true;
  // The server reads these two as its own words where one operand follows, and as a function's name where a list does.
  if (word === "NOT") return isOne;
  if (word === "LAST") return last === "SELECT" && isOne;
  if (word === "SELECT") return last === undefined ? at === 0 : ["EXPLAIN", "ANALYZE", "VERBOSE"].includes(last);
  if (word === "NOW") return isSign(tokens[at + 2], ")");
  if (word === "BY") return last === "GROUP" || last === "ORDER";
  if (word === "CASE") return hasWhen(tokens, at, places);
  if (word === "WHEN" && last === "CASE") return isOne && hasThen(tokens, behind(places, at + 1), places);
  if (GROUPINGS.has(word)) {
    // Only a list of the series takes a tag there, behind its first WHERE; every other one holds an expression.
    if (word === "TAGS" && last === "WHERE" && wordOf(tokens[0]) !== "SELECT") {
      const isFirst = tokens.findIndex((token) => wordOf(token) === "WHERE") === at - 1;
      const isSeries = [tokens[1], tokens[2]].some((token) => wordOf(token) === "TIMESERIES");
      return isFirst && isSeries && isTagFilter(tokens, at + 1);
    }
    return isGrouping && (last === "BY" || (word === "TAGS" && isSign(tokens[at - 1], ",")));
  }
  return BEHIND_OPERAND.has(word) && isBehindOperand(tokens, at, paths);
}

/** What a user writes in the place of a word the server could read as the name of a function. */
function insteadOf(tokens: readonly Token[], at: number, places: Places | undefined): string {
  const word = wordOf(tokens[at]) ?? "";
  const last = wordOf(tokens[at - 1]);
  if (places === undefined) {
    if (word === "ALL" && last === "SELECT") return "Leave the parentheses out behind SELECT ALL.";
    if (word === "ROW") return "Write (a, b) in the place of ROW(a, b).";
  } else {
    if (BEHIND_OPERAND.has(word) && isSign(tokens[last === "NOT" ? at - 2 : at - 1], "*")) {
      return `Put the path in front of ${word} in parentheses, such as (a.*) ${word} (1).`;
    }
    if (word === "CASE" && places.inner[at] === 1) return "Put a CASE that stands inside another one in parentheses.";
    if (word === "TAGS" && last === "WHERE") {
      return "TAGS filters a list of series alone, as TAGS(key) = 'value' or TAGS(key) CONTAINS 'text', with nothing beside it.";
    }
  }
  return "Turn off Read-only in its settings to run it.";
}

/** Why a text is not sent for a name a parenthesis follows that is no read of the server's own. */
function otherCall(tokens: readonly Token[], dialect: Dialect, version: string | undefined): string | undefined {
  const refused = (name: string, instead: string): string =>
    `This text calls ${shown(name)}, which this package does not know as a read, and ${READ_ONLY}. ${instead} Nothing was sent.`;
  const reads = readsOf(dialect, version);
  const inTable = dialect === "table" ? { places: tablePlacesOf(tokens), isLater: isLater(version) } : undefined;
  const places = dialect === "tree" ? placesOf(tokens) : undefined;
  // A statement that lists names its path in front of its first clause.
  const isList = LISTS.tree.has(wordOf(tokens[0]) ?? "");
  let clause = "";
  /** The brackets that are open here, and those that were where the clause began. */
  let [depth, outer] = [0, 0];
  for (const [at, token] of tokens.entries()) {
    const word = wordOf(token);
    const paths = clause === "FROM" || (isList && clause === "");
    if (isSign(token, "(", "[")) depth += 1;
    if (isSign(token, ")", "]")) depth -= 1;
    if (word !== undefined && CLAUSES.has(word) && !isSign(tokens[at - 1], ".")) {
      const next = BEHIND_CLAUSE.get(word);
      if (next === undefined || wordOf(tokens[at + 1]) === next) [clause, outer] = [word, depth];
    }
    // A pattern is the names of its variables, and a MATCH_RECOGNIZE without one is refused as a call itself.
    if (inTable?.places.patterns[at] === 1) continue;
    if (token.kind === "sign" && PATTERN_SIGNS.has(token.text)) return unplaced(token.text);
    if (!isSign(tokens[at + 1], "(") || token.kind === "sign") continue;
    if (token.kind !== "word" && token.kind !== "name") return refused("a quoted text", insteadOf(tokens, at, places));
    if (reads.has(token.text.toUpperCase())) continue;
    const isGrammar =
      word !== undefined &&
      (inTable === undefined
        ? isTreeGrammar(tokens, at, word, { places: places!, paths, isGrouping: clause === "GROUP" && depth === outer })
        : isTableGrammar(tokens, at, word, inTable));
    if (!isGrammar) return refused(token.text, insteadOf(tokens, at, places));
  }
  return undefined;
}

/** Why a read-only connection to a server of `version` does not send `text`, or undefined for a read. */
export function refuseWrite(text: string, dialect: Dialect, version: string | undefined): string | undefined {
  const tokens: Token[] = [];
  for (const token of tokensOf(text, dialect)) {
    if (token.kind === "comment") continue;
    const isKnown = token.kind !== "sign" || SIGNS.has(token.text);
    if (token.kind === "open" || (!isKnown && (dialect === "tree" || !PATTERN_SIGNS.has(token.text)))) {
      return shownSentence(unplaced(token.text));
    }
    if (dialect === "table" && token.kind === "word" && /[^\0-\x7f]/.test(token.text)) return NOT_ASCII;
    tokens.push(token);
  }
  if (tokens.length === 0) return NO_STATEMENT;
  const other = otherStart(tokens, dialect);
  if (other !== undefined) {
    const instead =
      other === "EXPLAIN EXECUTE"
        ? "write the SELECT itself behind EXPLAIN"
        : "turn off Read-only in its settings to run it";
    return shownSentence(
      `${shown(other)} is not a read this package knows, and ${READ_ONLY}: ${instead}. Nothing was sent.`,
    );
  }
  if (dialect === "tree" && tokens.some((token) => wordOf(token) === "INTO")) return INTO;
  const call = otherCall(tokens, dialect, version);
  return call === undefined ? undefined : shownSentence(call);
}
