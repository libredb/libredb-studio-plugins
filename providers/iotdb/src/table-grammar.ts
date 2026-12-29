/**
 * Where a word of the table model with a parenthesis behind it is one of the grammar and no function's name. The server
 * lets a function be named as most of its words, so each of those counts only where the grammar has no call: this module
 * says so by the clause a word stands in and by what its brackets hold.
 */
import { isSign, type Token, wordOf } from "./statement";

/** The words of the table model a query starts with. */
export const TABLE_QUERIES: ReadonlySet<string> = new Set(["SELECT", "WITH", "FROM", "TABLE"]);
/** The words no function is named as, and those the grammar tries before a function. */
const RESERVED: ReadonlySet<string> = new Set(
  "SELECT DISTINCT FROM JOIN ON USING WHERE AND OR NOT IN BY HAVING WHEN THEN ELSE CASE BETWEEN LIKE AS UNION INTERSECT EXCEPT EXISTS CUBE ROLLUP ASOF TABLE NOW EXTRACT DATE_BIN_GAPFILL".split(
    " ",
  ),
);
/** The clauses that hold expressions alone, and those that hold tables, where a call is one of a table function. */
const OF_EXPRESSIONS: ReadonlySet<string> = new Set(["SELECT", "WHERE", "HAVING", "BY"]);
const OF_TABLES: ReadonlySet<string> = new Set(["FROM", "JOIN", "ON"]);
/** The functions MATCH_RECOGNIZE alone has. In its measures and definitions the server calls no other one so named. */
const OF_A_MATCH: ReadonlySet<string> = new Set("CLASSIFIER MATCH_NUMBER NEXT PREV RPR_FIRST RPR_LAST".split(" "));
/** The words of MATCH_RECOGNIZE that no item of a list goes beyond. */
const ENDS_ITEM: ReadonlySet<string> = new Set(["MEASURES", "PATTERN", "DEFINE"]);

/** What is known of a text before it is read word by word. */
export interface TablePlaces {
  /** Whether an expression, and no table, stands at each place. */
  readonly expressions: Uint8Array;
  /** Whether each place is inside a PATTERN, which holds the names of its variables and no call. */
  readonly patterns: Uint8Array;
  /** The item of MATCH_RECOGNIZE each place is in, 0 for none, and the items that give a name, as no sort key does. */
  readonly items: Int32Array;
  readonly named: ReadonlySet<number>;
  /** The opening brackets of each MATCH_RECOGNIZE, of its PATTERN, and of each that holds an AS of its own. */
  readonly matches: ReadonlySet<number>;
  readonly shapes: ReadonlySet<number>;
  readonly renames: ReadonlySet<number>;
}

/** Whether a point in front of the word at `at` makes it a part of a longer name; one behind digits ends a number. */
function isQualified(tokens: readonly Token[], at: number): boolean {
  const before = tokens[at - 2];
  return isSign(tokens[at - 1], ".") && !(before?.kind === "word" && /^\d/.test(before.text));
}

export function tablePlacesOf(tokens: readonly Token[]): TablePlaces {
  const size = tokens.length;
  const [expressions, patterns, items] = [new Uint8Array(size), new Uint8Array(size), new Int32Array(size)];
  const [named, matches, shapes, renames] = [
    new Set<number>(),
    new Set<number>(),
    new Set<number>(),
    new Set<number>(),
  ];
  /**
   * The brackets that are open, the text itself the first: where each opens, whether it is the one of MATCH_RECOGNIZE, and
   * what holds at this place of it. A text may open as many as it has signs, so none is an object.
   */
  const [opens, isMatch] = [new Int32Array(size + 1).fill(-1), new Uint8Array(size + 1)];
  const [inExpression, inPattern, item] = [
    new Uint8Array(size + 1),
    new Uint8Array(size + 1),
    new Int32Array(size + 1),
  ];
  let level = 0;
  let count = 0;
  for (const [at, token] of tokens.entries()) {
    const word = isQualified(tokens, at) ? undefined : wordOf(token);
    if (word !== undefined && OF_EXPRESSIONS.has(word)) inExpression[level] = 1;
    if (word !== undefined && OF_TABLES.has(word)) inExpression[level] = 0;
    if (isMatch[level] === 1) {
      const endsItem = word !== undefined && ENDS_ITEM.has(word);
      // Each of the three is followed by expressions, or by a bracket that is no call.
      if (endsItem) inExpression[level] = 1;
      if (endsItem || isSign(token, ",")) item[level] = count += 1;
      if (word === "AS") named.add(item[level]!);
    }
    if (word === "AS") renames.add(opens[level]!);
    expressions[at] = inExpression[level]!;
    patterns[at] = inPattern[level]!;
    items[at] = item[level]!;
    if (isSign(token, "(")) {
      const before = tokens[at - 1];
      const name = wordOf(before);
      const opensMatch = name === "MATCH_RECOGNIZE";
      const isQuery = TABLE_QUERIES.has(wordOf(tokens[at + 1]) ?? "");
      // What a call is given are expressions, and any other bracket holds what could stand in its place.
      const isCall = before?.kind === "name" || (name !== undefined && !RESERVED.has(name));
      const isExpression = !opensMatch && name !== "TABLE" && (isCall || inExpression[level] === 1);
      const isPattern = inPattern[level] === 1 || (isMatch[level] === 1 && name === "PATTERN");
      const own = opensMatch ? (count += 1) : isQuery ? 0 : item[level]!;
      level += 1;
      opens[level] = at;
      isMatch[level] = opensMatch ? 1 : 0;
      inExpression[level] = isExpression ? 1 : 0;
      inPattern[level] = isPattern ? 1 : 0;
      item[level] = own;
    }
    if (isSign(token, ")") && level > 0) {
      level -= 1;
      // The grammar has one bracket that these two follow, and no expression ends in front of them there.
      if (isMatch[level] === 1 && ["DEFINE", "SUBSET"].includes(wordOf(tokens[at + 1]) ?? "")) {
        matches.add(opens[level]!);
        shapes.add(opens[level + 1]!);
      }
    }
  }
  return { expressions, patterns, items, named, matches, shapes, renames };
}

/** Whether the word at `at`, which a parenthesis follows, stands there as one every version of the grammar has. */
function isOfEveryVersion(tokens: readonly Token[], at: number, word: string, { items }: TablePlaces): boolean {
  const last = wordOf(tokens[at - 1]) ?? "";
  // A comparison with the rows of a query; a function of the user's may take a table as well.
  const asks = isSign(tokens[at - 1], "=", "<", ">") && TABLE_QUERIES.has(wordOf(tokens[at + 2]) ?? "");
  switch (word) {
    case "ALL":
      return asks || ["UNION", "INTERSECT", "EXCEPT"].includes(last);
    case "ANY":
    case "SOME":
      return asks;
    case "OVER":
      return isSign(tokens[at - 1], ")");
    case "SETS":
      return last === "GROUPING";
    case "MATERIALIZED":
      // A definition of MATCH_RECOGNIZE has an AS in front of an expression.
      return last === "AS" && items[at] === 0;
    case "EXPLAIN":
      return at === 0;
    case "ANALYZE":
      return at === 1 && last === "EXPLAIN";
    case "VERBOSE":
      return at === 2 && last === "ANALYZE";
    default:
      return RESERVED.has(word);
  }
}

/** The same for the forms a server has from the version of the later functions on. */
function isOfLaterVersions(tokens: readonly Token[], at: number, word: string, places: TablePlaces): boolean {
  const open = at + 1;
  const inside = tokens[open + 1];
  switch (word) {
    case "MATCH_RECOGNIZE":
      return places.matches.has(open);
    case "PATTERN":
      return places.shapes.has(open);
    case "COLUMNS":
      return (
        places.expressions[at] === 1 &&
        (isSign(inside, "*") || inside?.kind === "literal") &&
        isSign(tokens[open + 2], ")") &&
        // A window behind it and the word for the rows of a match in front of it make it a call.
        !["OVER", "IGNORE", "RESPECT"].includes(wordOf(tokens[open + 3]) ?? "") &&
        !["FINAL", "RUNNING"].includes(wordOf(tokens[at - 1]) ?? "")
      );
    case "TRY_CAST":
      return places.expressions[at] === 1 && places.renames.has(open);
    default:
      return OF_A_MATCH.has(word) && places.named.has(places.items[at]!);
  }
}

/** Whether the word at `at`, which a parenthesis follows, is one of the grammar on a server that `isLater` or not. */
export function isTableGrammar(
  tokens: readonly Token[],
  at: number,
  word: string,
  { places, isLater }: { readonly places: TablePlaces; readonly isLater: boolean },
): boolean {
  if (isQualified(tokens, at)) return false;
  return isOfEveryVersion(tokens, at, word, places) || (isLater && isOfLaterVersions(tokens, at, word, places));
}
