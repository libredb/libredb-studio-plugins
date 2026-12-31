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

/** What is known of a text before it is read word by word. */
export interface TablePlaces {
  /** Whether an expression, and no table, stands at each place. */
  readonly expressions: Uint8Array;
  /** The opening brackets that hold an AS of their own. */
  readonly renames: ReadonlySet<number>;
}

/** Whether a point in front of the word at `at` makes it a part of a longer name. */
function isQualified(tokens: readonly Token[], at: number): boolean {
  return isSign(tokens[at - 1], ".");
}

export function tablePlacesOf(tokens: readonly Token[]): TablePlaces {
  const size = tokens.length;
  const expressions = new Uint8Array(size);
  const renames = new Set<number>();
  /**
   * The brackets that are open, the text itself the first: where each opens, and what holds at this place of it. A text may
   * open as many as it has signs, so none is an object.
   */
  const [opens, inExpression] = [new Int32Array(size + 1).fill(-1), new Uint8Array(size + 1)];
  let level = 0;
  for (const [at, token] of tokens.entries()) {
    const word = isQualified(tokens, at) ? undefined : wordOf(token);
    if (word !== undefined && OF_EXPRESSIONS.has(word)) inExpression[level] = 1;
    if (word !== undefined && OF_TABLES.has(word)) inExpression[level] = 0;
    if (word === "AS") renames.add(opens[level]!);
    expressions[at] = inExpression[level]!;
    if (isSign(token, "(")) {
      const before = tokens[at - 1];
      const name = wordOf(before);
      // What a call is given are expressions, and any other bracket holds what could stand in its place.
      const isCall = before?.kind === "name" || (name !== undefined && !RESERVED.has(name));
      const isExpression = name !== "TABLE" && (isCall || inExpression[level] === 1);
      level += 1;
      opens[level] = at;
      inExpression[level] = isExpression ? 1 : 0;
    }
    if (isSign(token, ")") && level > 0) level -= 1;
  }
  return { expressions, renames };
}

/** Whether the word at `at`, which a parenthesis follows, stands there as one every version of the grammar has. */
function isOfEveryVersion(tokens: readonly Token[], at: number, word: string): boolean {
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
      return last === "AS";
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
      return false;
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
  return isOfEveryVersion(tokens, at, word) || (isLater && isOfLaterVersions(tokens, at, word, places));
}
