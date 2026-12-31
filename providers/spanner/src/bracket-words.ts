/**
 * The words that stand before a bracket as syntax and name a function as well: neither dialect reserves them, so
 * `WALK(1)` calls a user's function of that name and `MATCH WALK (a)` calls nothing. Each counts as syntax only where
 * the words before it, or the first one in its bracket, leave no other reading. Anywhere else it is a call.
 */
import type { Dialect } from "./connection-options";
import { isMark, isWord, type Token } from "./statement-reader";

export interface BracketPlace {
  readonly tokens: readonly Token[];
  /** Where the word stands. */
  readonly at: number;
  /** Where its bracket opens. */
  readonly opens: number;
  /** Where the bracket opened that closes at a place before the word. */
  readonly opened: ReadonlyMap<number, number>;
}

const words = (names: string): ReadonlySet<string> => new Set(names.split(" "));
const isPart = (token: Token | undefined): boolean => token?.kind === "word" || token?.kind === "name";
const isOneOf = (token: Token | undefined, names: ReadonlySet<string>): boolean =>
  token?.kind === "word" && names.has(token.value.toUpperCase());

/** Behind one of these an expression begins that is true or false. */
const CONDITION = words("WHERE AND OR ON HAVING WHEN NOT");
/**
 * What can stand behind one of these and is no operand: what an expression begins with, the operators `NOT` turns
 * round, as in `a NOT LIKE b`, and the two words of `HAVING MAX b` within an aggregate.
 */
const NO_OPERAND = words(
  "NOT CASE ALL ANY SOME DISTINCT EXISTS ARRAY ROW INTERVAL WITH SELECT LATERAL ONLY UNNEST " +
    "BETWEEN LIKE ILIKE IN SIMILAR MAX MIN",
);
const PATH_WORDS = words("WALK TRAIL ACYCLIC SIMPLE PATH SHORTEST CHEAPEST ANY ALL");
const SET_OPERATIONS = words("UNION INTERSECT EXCEPT");
const JOINS = words("LEFT RIGHT FULL INNER OUTER CROSS NATURAL");
const QUERIES = words("SELECT WITH TABLE");

/** Whether the name that ends at `at` is the type of `SELECT AS a.b`, behind which the first column follows. */
function isSelectedType(tokens: readonly Token[], at: number): boolean {
  let first = at;
  while (isMark(tokens[first - 1], ".")) first -= 2;
  return isWord(tokens[first - 1], "AS") && isWord(tokens[first - 2], "SELECT");
}

/** Whether an operand ends at `at`, behind which an operator or a clause can follow and never a call. */
function endsOperand({ tokens, opened }: BracketPlace, at: number): boolean {
  const token = tokens[at];
  switch (token?.kind) {
    case "number":
    case "text":
    case "name":
      return true;
    case "word":
      return (
        (isMark(tokens[at - 1], ".") && isPart(tokens[at - 2])) ||
        (isOneOf(tokens[at - 1], CONDITION) && !isOneOf(token, NO_OPERAND))
      );
    case "mark": {
      if (isMark(token, "]") || isMark(token, "}")) return true;
      if (!isMark(token, ")")) return false;
      // Behind the bracket of DISTINCT ON the first column follows.
      const open = opened.get(at);
      return open !== undefined && !(isWord(tokens[open - 1], "ON") && isWord(tokens[open - 2], "DISTINCT"));
    }
    default:
      return false;
  }
}

/** Whether the word at `at` begins the pattern of a graph query. */
function isMatch(place: BracketPlace, at: number): boolean {
  const { tokens } = place;
  if (!isWord(tokens[at], "MATCH")) return false;
  const before = tokens[at - 1];
  return (
    endsOperand(place, at - 1) ||
    isWord(before, "OPTIONAL") ||
    isWord(before, "NEXT") ||
    isMark(before, "{") ||
    ((isWord(before, "ALL") || isWord(before, "DISTINCT")) && isOneOf(tokens[at - 2], SET_OPERATIONS)) ||
    // The graph's name.
    (isPart(before) &&
      (isWord(tokens[at - 2], "GRAPH") || (isMark(tokens[at - 2], "(") && isWord(tokens[at - 3], "GRAPH_TABLE"))))
  );
}

/** Whether only words of a path stand between `MATCH`, or a path's name behind it, and `at`. */
function isInPath(place: BracketPlace, at: number): boolean {
  const { tokens } = place;
  let before = at - 1;
  while (isOneOf(tokens[before], PATH_WORDS) || tokens[before]?.kind === "number") before -= 1;
  if (isMark(tokens[before], "=") && isPart(tokens[before - 1])) before -= 2;
  return isMatch(place, before);
}

const isPiped = ({ tokens, at }: BracketPlace): boolean => isMark(tokens[at - 1], ">") && isMark(tokens[at - 2], "|");
const isLike = (place: BracketPlace): boolean =>
  endsOperand(place, place.at - (isWord(place.tokens[place.at - 1], "NOT") ? 2 : 1));

type Reading = (place: BracketPlace) => boolean;

const inPath: Reading = (place) => isInPath(place, place.at);
const behindOperand: Reading = (place) => endsOperand(place, place.at - 1);
const behindOperandOrNext: Reading = (place) =>
  endsOperand(place, place.at - 1) || isWord(place.tokens[place.at - 1], "NEXT");

const READINGS: Readonly<Record<Dialect, ReadonlyMap<string, Reading>>> = Object.freeze({
  g: new Map<string, Reading>([
    ["ACYCLIC", inPath],
    ["AGGREGATE", isPiped],
    ["CHEAPEST", inPath],
    ["EXTEND", isPiped],
    ["FILTER", behindOperandOrNext],
    ["MATCH", (place) => isMatch(place, place.at)],
    ["PATH", inPath],
    ["RETURN", behindOperandOrNext],
    ["SHORTEST", inPath],
    ["SIMPLE", inPath],
    ["TRAIL", inPath],
    ["WALK", inPath],
  ]),
  p: new Map<string, Reading>([
    ["BY", ({ tokens, at }) => isOneOf(tokens[at - 1], words("GROUP ORDER PARTITION"))],
    ["FILTER", behindOperand],
    ["ILIKE", isLike],
    [
      "JOIN",
      (place) =>
        isOneOf(place.tokens[place.at - 1], JOINS) ||
        isOneOf(place.tokens[place.opens + 1], QUERIES) ||
        // Alone it is a column's name.
        (isWord(place.tokens[place.opens + 1], "VALUES") && isMark(place.tokens[place.opens + 2], "(")) ||
        endsOperand(place, place.at - 1),
    ],
    ["LIKE", isLike],
    [
      "MATERIALIZED",
      ({ tokens, at }) =>
        isWord(tokens[at - 1], "AS") || (isWord(tokens[at - 1], "NOT") && isWord(tokens[at - 2], "AS")),
    ],
    ["OVER", behindOperand],
    [
      "TIMESTAMPTZ",
      ({ tokens, at }) => isWord(tokens[at - 1], "AS") || (isMark(tokens[at - 1], ":") && isMark(tokens[at - 2], ":")),
    ],
    ["VARYING", ({ tokens, at }) => isOneOf(tokens[at - 1], words("CHARACTER CHAR"))],
  ]),
});

/** The words this module reads, by dialect. */
export const wordsReadByPlace = (dialect: Dialect): readonly string[] => [...READINGS[dialect].keys()];

/** Whether the word at `place` stands before its bracket as syntax. */
export function isSyntax(dialect: Dialect, place: BracketPlace): boolean {
  const word = place.tokens[place.at];
  if (word?.kind !== "word" || isSelectedType(place.tokens, place.at - 1)) return false;
  return READINGS[dialect].get(word.value.toUpperCase())?.(place) === true;
}
