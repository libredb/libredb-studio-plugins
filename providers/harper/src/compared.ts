/**
 * What this package sends in a SELECT although its answers were not compared with another database. The result names it.
 * A HAVING and an ON hold nothing of it (terms.ts).
 */
import { FUNCTIONS } from "./functions";
import { isName, isSign, type Token, wordOf } from "./texts";

/** The functions whose answers were compared, in lower case. */
const COMPARED: ReadonlySet<string> = new Set(
  "abs array avg cast ceil coalesce concat concat_ws convert count date_diff day distinct_array exp floor group_concat if ifnull iif instr len length lower max mean median min month nullif prod regexp_like replace round sqrt substring sum trim upper year".split(
    " ",
  ),
);
/** The words of a SELECT that were not compared and need no bracket behind them. */
const WORDS = /^(?:curdate|current_date|current_timestamp|escape|fetch|glob|ilike|percent|regexp|unique|using)$/;
/** The most arguments of a function that were compared, where it is not one. CAST has a type behind its AS. */
const ARGUMENTS: ReadonlyMap<string, number> = new Map([
  ["coalesce", Number.POSITIVE_INFINITY],
  ["concat", Number.POSITIVE_INFINITY],
  ["concat_ws", Number.POSITIVE_INFINITY],
  ["convert", 2],
  ["date_diff", 3],
  ["if", 3],
  ["ifnull", 2],
  ["iif", 3],
  ["instr", 2],
  ["nullif", 2],
  ["regexp_like", 2],
  ["replace", 3],
  ["round", 2],
  ["substring", 3],
]);
/** The types of a CAST and a CONVERT that were compared. */
const TYPES = /^(?:int|varchar)$/;
const NO_PLACE = "SUBSTRING from a place that is no number from 1 on";
/** The most tables that were joined in a comparison. */
const MOST_TABLES = 3;

/** What `token` is of these, as the result names it. */
function namedAt(tokens: readonly Token[], token: Token, at: number): string | undefined {
  const behind = tokens[at + 1];
  if (isSign(token, "||")) return "||";
  if (isSign(behind, "=") && (isSign(token, "=") || isSign(token, "!="))) {
    if (isSign(tokens[at - 1], "=")) return undefined;
    return isSign(tokens[at + 2], "=") ? "===" : `${token.value}=`;
  }
  const word = isSign(tokens[at - 1], ".") ? "" : wordOf(token);
  if (word === "nulls") return `NULLS ${wordOf(behind).toUpperCase()}`;
  if (WORDS.test(word)) return word.toUpperCase();
  const next = wordOf(behind);
  if (/^(?:full|natural)$/.test(word) && /^(?:inner|join|left|outer|right)$/.test(next)) {
    return `${word.toUpperCase()}${next === "join" ? "" : ` ${next.toUpperCase()}`} JOIN`;
  }
  if (word === "outer" && next === "join" && !/^(?:full|left|right)$/.test(wordOf(tokens[at - 1]))) return "OUTER JOIN";
  if (word === "collate" && next === "nocase") return "COLLATE";
  if (word === "in" && !isSign(behind, "(")) return "IN without brackets";
  const isCall = isSign(behind, "(") && ((FUNCTIONS.has(word) && !COMPARED.has(word)) || /^(?:any|all)$/.test(word));
  return isCall ? word.toUpperCase() : undefined;
}

/** Whether a whole number from 1 on is all of the argument at `at`. Harper counts any other place from the end. */
const isPlace = (tokens: readonly Token[], at: number): boolean =>
  tokens[at]?.kind === "number" &&
  Number.isInteger(Number(tokens[at]?.value)) &&
  Number(tokens[at]?.value) >= 1 &&
  (isSign(tokens[at + 1], ",") || isSign(tokens[at + 1], ")"));

/** What of the calls of compared functions was not: more arguments, another place of a text, and another type. */
function namedInCalls(tokens: readonly Token[]): readonly string[] {
  const found: string[] = [];
  const open: { readonly word: string; commas: number }[] = [];
  for (const [at, token] of tokens.entries()) {
    const [call, before] = [open.at(-1), tokens[at - 1]];
    if (isSign(token, "(")) {
      open.push({ word: isSign(tokens[at - 2], ".") ? "" : wordOf(before), commas: 0 });
    } else if (isSign(token, ")")) {
      open.pop();
      const { word, commas } = call ?? { word: "", commas: 0 };
      const isMore = COMPARED.has(word) && commas >= (ARGUMENTS.get(word) ?? 1);
      if (isMore) found.push(`${word.toUpperCase()} with ${commas + 1} arguments`);
    } else if (isSign(token, ",") && call !== undefined) {
      call.commas += 1;
      if (call.word === "substring" && call.commas === 1 && !isPlace(tokens, at + 1)) found.push(NO_PLACE);
    }
    const isType =
      (call?.word === "cast" && wordOf(before) === "as") ||
      (call?.word === "convert" && wordOf(tokens[at - 2]) === "convert");
    if (isType && isName(token) && !TYPES.test(token.value.toLowerCase())) {
      found.push(`${call.word.toUpperCase()} to ${token.value.toUpperCase()}`);
    }
  }
  return found;
}

/** What of a SELECT of `tables` tables was not compared, each once. */
export function uncomparedIn(tokens: readonly Token[], tables: number): readonly string[] {
  const named = new Set(tokens.flatMap((token, at) => namedAt(tokens, token, at) ?? []));
  for (const each of namedInCalls(tokens)) named.add(each);
  if (tables > MOST_TABLES) named.add("a join of four tables or more");
  return [...named];
}
