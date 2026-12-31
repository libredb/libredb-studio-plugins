/**
 * The conditions of a SELECT that Harper reads in its own way. Each refusal says the spelling that both releases read
 * alike. An UPDATE and a DELETE are held to a form of their own (writes.ts).
 */
import { refusedBeforeSend } from "./errors";
import { FUNCTIONS } from "./functions";
import { shownSentence } from "./shown";
import { isName, isSign, type Token, wordOf } from "./texts";

/** How a text is compared: as equal, in any other way, or not at all, as an argument is. */
type Compared = "equal" | "other" | undefined;

interface Within {
  readonly compared: Compared;
  /** Whether a NOT stands before what is read here. */
  negated: boolean;
}

/** The signs that ask for an order. The other two of a comparison are = and an unequal one. */
const ORDER = /^[<>]=?$/;
const UNEQUAL = /^(?:<>|!=)$/;
/** The words that end the condition a NOT turns around. */
const ENDS_CONDITION = /^(?:and|or|when|then|else|end|group|order|having|limit)$/;
/** The words behind which a NOT is part of a comparison and turns no whole condition around. */
const OWN_NOT = /^(?:in|like|between|regexp|null)$/;

const COLUMN_FIRST = "Harper 5.3 reads 1 < column as column < 1. Write the column first: column > 1.";
const NOT_IN =
  "Harper reads NOT column IN (values) in its own way. Write column NOT IN (values), or column IN (values) where two NOTs stand.";
const NOT_BETWEEN =
  "Harper reads NOT column BETWEEN a AND b in its own way. Write column NOT BETWEEN a AND b, or column BETWEEN a AND b where two NOTs stand.";
const NOT_COMPARED =
  "Harper before 5.4 reads a NOT in front of a comparison in its own way. Write the opposite, such as column <> value for NOT column = value.";
const NOT_BRACKET =
  "Harper before 5.4 reads a NOT in front of a bracket, an IF or a CASE in its own way. Write the opposite of what it holds, such as <> for =.";
const IN_CASE =
  "Harper can leave out the rows that a CASE inside a condition is meant to find. Write the condition with AND and OR, such as (a = 1 AND b = 2) OR c = 3.";
const IN_IF =
  "Harper before 5.4 can leave out the rows that a comparison inside an IF is false for. Write the condition with AND and OR, such as (a = 1 AND b = 2) OR c = 3.";
const CASE_ELSE =
  "Harper leaves out the ELSE of a CASE and answers no value there. Write IF(condition, value, other value) in its place.";
const CHAINED =
  "Harper reads a comparison of a comparison, such as a > 1 IS TRUE or (a = 1) = (b = 2), in its own way. Compare columns and values alone, and join the comparisons with AND and OR.";
const IS_VALUE =
  "Harper reads IS in its own way but for IS NULL, IS NOT NULL, IS TRUE and IS FALSE. Write column = false OR column IS NULL for column IS NOT TRUE, and column = value for column IS value.";
const NULL_IN =
  "Harper finds no row by the values of an IN with NULL among them. Write column IN (values) OR column IS NULL.";
const QUOTE_INSIDE =
  "This package sends a text with a quote inside it to Harper 5.4 and newer, and to an older server only as a whole value of an INSERT. LIKE with _ in its place finds the row.";

/** A date with a time and a zone, which Harper compares as one. */
const DATE = /^\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:[+-][0-2]\d:[0-5]\d|Z)$/;
const CONSTANT = /^(?:true|TRUE|false|FALSE|null|NULL|undefined|NaN)$/;

/** Whether Harper takes the text for a number: not one that begins with a zero, nor one with an exponent. */
const isNumeric = (text: string): boolean =>
  text.trim() !== "" && Number.isFinite(Number(text)) && !/^0(?!$|\.)/.test(text) && !/e/i.test(text);

/** Whether Harper compares the text as the value it looks like, which no text is equal to. */
const isTaken = (text: string): boolean => isNumeric(text) || CONSTANT.test(text) || DATE.test(text);

function takenFor(text: string): string {
  const shown = text.slice(0, 80);
  const time = DATE.test(text) ? Date.parse(text) : Number.NaN;
  if (!Number.isNaN(time)) {
    return shownSentence(
      `Harper compares '${shown}' here as the value it looks like, a date. Behind <, >, <= or >= write ${time} for an attribute of the type Date. For a text write < or >= and leave the time zone out.`,
    );
  }
  const like = isNumeric(text) ? `, or NOT LIKE '${shown}'` : "";
  return shownSentence(
    `Harper compares '${shown}' here as the value it looks like, so a row that holds this text is taken for another. Write such a value without quotes. For a text write = '${shown}' without a NOT${like}.`,
  );
}

/** How what stands behind the token at `at` is compared, by the sign or the word there. */
function comparedBehind(tokens: readonly Token[], at: number, within: Within): Compared {
  const token = tokens[at];
  if (token?.kind === "sign") {
    if (ORDER.test(token.value) || UNEQUAL.test(token.value)) return "other";
    // Harper knows == and !== too.
    if (token.value === "=") return UNEQUAL.test(tokens[at - 1]?.value ?? "") ? "other" : "equal";
    return token.value === "(" || token.value === "," ? within.compared : undefined;
  }
  const word = wordOf(token);
  if (word === "in") return wordOf(tokens[at - 1]) === "not" ? "other" : "equal";
  return word === "any" || word === "all" ? comparedBehind(tokens, at - 1, within) : undefined;
}

/** How the text at `at` is compared, from either side of it. */
function comparedAt(tokens: readonly Token[], at: number, within: Within): Compared {
  const behind = tokens[at + 1];
  const before = comparedBehind(tokens, at - 1, within);
  if (before !== undefined || behind?.kind !== "sign") return before;
  if (behind.value === "=") return "equal";
  return ORDER.test(behind.value) || UNEQUAL.test(behind.value) ? "other" : undefined;
}

/** Whether Harper takes the text at `at` for another value where it matters. */
function isMistaken(tokens: readonly Token[], at: number, within: Within): boolean {
  const { value } = tokens[at] as Token;
  if (!isTaken(value)) return false;
  let like = at - 1;
  while (isSign(tokens[like], "(")) like -= 1;
  if (wordOf(tokens[like]) === "like") {
    return !isNumeric(value) && (within.negated || wordOf(tokens[like - 1]) === "not");
  }
  const compared = comparedAt(tokens, at, within);
  return compared === "other" || (compared === "equal" && within.negated);
}

/** Whether the value at `at` begins what is compared and stands in front of a sign that asks for an order. */
function isBeforeColumn(tokens: readonly Token[], at: number): boolean {
  const [before, token, behind] = tokens.slice(at - 1, at + 2);
  if (token?.kind !== "number" && token?.kind !== "text") return false;
  if (behind?.kind !== "sign" || !ORDER.test(behind.value)) return false;
  return before?.kind === "word" || isSign(before, "(") || isSign(before, ",");
}

/** A column by which alone a SELECT orders downwards, and which it bounds in a way that Harper misreads for a key. */
export interface Backwards {
  readonly column: string;
  /** The column as the statement writes it. */
  readonly written: string;
}

/** The sign that compares the column whose name ends at `at` with a bound, or undefined where none does. */
function boundBy(tokens: readonly Token[], at: number): string | undefined {
  let [first, behind] = [at, at + 1];
  while (isSign(tokens[first - 1], ".")) first -= 2;
  while (isSign(tokens[first - 1], "(") && isSign(tokens[behind], ")") && !FUNCTIONS.has(wordOf(tokens[first - 2]))) {
    first -= 1;
    behind += 1;
  }
  const sign = tokens[behind];
  return sign?.kind === "sign" && ORDER.test(sign.value) ? sign.value : undefined;
}

/**
 * What a SELECT of one table reads backwards. Harper takes the row of a lone bound in for `<` and leaves it out for `>=`,
 * and of two bounds it takes the row of each as the other one is written. With a second column behind the first it
 * sorts by itself, and reads each bound as it is written.
 */
export function backwardsOf(tokens: readonly Token[]): Backwards | undefined {
  const [where, order] = ["where", "order"].map((word) => tokens.findIndex((token) => wordOf(token) === word));
  if (where === undefined || order === undefined || where === -1 || order === -1) return undefined;
  if (tokens.some((token) => wordOf(token) === "group")) return undefined;
  const list = tokens.slice(order + 2).filter((token) => !isSign(token, "(") && !isSign(token, ")"));
  const down = list.findIndex((token) => wordOf(token) === "desc");
  const name = list[down - 1];
  if (name === undefined || !(down === 1 || (down === 3 && isSign(list[1], ".")))) return undefined;
  if (isSign(list[wordOf(list[down + 1]) === "nulls" ? down + 3 : down + 1], ",")) return undefined;
  const conditions = tokens.slice(where, order);
  const signs = conditions.flatMap((token, at) =>
    isName(token) && token.value === name.value ? (boundBy(conditions, at) ?? []) : [],
  );
  const isTurned = conditions.some((token, at) => wordOf(token) === "not" && !OWN_NOT.test(wordOf(conditions[at + 1])));
  const isMisread =
    signs.includes("<") || signs.includes(">=") || (signs.length > 1 && (isTurned || new Set(signs).size > 1));
  if (!isMisread) return undefined;
  const written = list.slice(0, down).map(({ kind, value }) => (kind === "name" ? `\`${value}\`` : value));
  return { column: name.value, written: written.join("") };
}

/** What is said of a SELECT that reads backwards by the key of its table. */
export const backwardsByKey = ({ written }: Backwards): Error =>
  refusedBeforeSend(
    shownSentence(
      `Harper puts the row of a bound on the wrong side of it where a SELECT reads backwards by the key. Write ORDER BY ${written} DESC, ${written} DESC, which asks for the same rows in the same order.`,
    ),
  );

/** What stands behind the column at `at`, or undefined where no column stands there. */
function behindColumn(tokens: readonly Token[], at: number): Token | undefined {
  let last = at;
  while (isName(tokens[last]) && isSign(tokens[last + 1], ".")) last += 2;
  return isName(tokens[last]) ? tokens[last + 1] : undefined;
}

/** The IN or the BETWEEN that each NOT turns around, by the place of the NOT. The tokens are read once, from the end. */
function turnedAround(tokens: readonly Token[]): ReadonlyMap<number, string> {
  const turned = new Map<number, string>();
  /** The next such word of each bracket that is open here. */
  const ahead: string[] = [""];
  for (let at = tokens.length - 1; at >= 0; at -= 1) {
    const [token, word] = [tokens[at], wordOf(tokens[at])];
    if (isSign(token, ")")) ahead.push("");
    else if (isSign(token, "(")) ahead.pop();
    else if (word === "not") turned.set(at, ahead.at(-1) ?? "");
    else if (word === "in" || word === "between") ahead.splice(-1, 1, word);
    else if (ENDS_CONDITION.test(word)) ahead.splice(-1, 1, "");
  }
  return turned;
}

/** @throws The refusal of the NOT at `at`, which turns the word `turned` around, where Harper reads it in its own way. */
function refuseNot(tokens: readonly Token[], at: number, turned: string | undefined, isBefore54: boolean): void {
  const next = wordOf(tokens[at + 1]);
  if (OWN_NOT.test(next)) return;
  if (turned === "in") throw refusedBeforeSend(NOT_IN);
  if (turned === "between") throw refusedBeforeSend(NOT_BETWEEN);
  if (!isBefore54) return;
  if (isSign(tokens[at + 1], "(") || /^(?:if|iif|case)$/.test(next)) throw refusedBeforeSend(NOT_BRACKET);
  const behind = behindColumn(tokens, at + 1);
  if (behind?.kind === "sign" && (behind.value === "=" || ORDER.test(behind.value) || UNEQUAL.test(behind.value))) {
    throw refusedBeforeSend(NOT_COMPARED);
  }
}

const isComparison = (token: Token | undefined): boolean =>
  token?.kind === "sign" && /^(?:[<>]=?|<>|!?=)$/.test(token.value);

/** The places of the brackets inside which something is compared. */
function comparingBrackets(tokens: readonly Token[]): ReadonlySet<number> {
  const comparing = new Set<number>();
  const open: { readonly at: number; compares: boolean }[] = [];
  for (const [at, token] of tokens.entries()) {
    const within = open.at(-1);
    if (isSign(token, "(")) open.push({ at, compares: false });
    else if (isSign(token, ")")) {
      const closed = open.pop();
      const around = open.at(-1);
      if (closed?.compares !== true) continue;
      comparing.add(closed.at);
      if (around !== undefined) around.compares = true;
    } else if (within !== undefined) {
      if (isComparison(token) || /^(?:in|like|between|regexp)$/.test(wordOf(token))) within.compares = true;
    }
  }
  return comparing;
}

/** The words behind which another condition or expression begins. */
const BEGINS_EXPRESSION =
  /^(?:select|distinct|from|join|on|where|and|or|when|then|else|end|group|by|having|order|limit|offset)$/;

/** @throws The refusal of a comparison that has another one on a side, and of an IS and an IN that find other rows. */
function refuseChained(tokens: readonly Token[], comparing: ReadonlySet<number>): void {
  /** For each open bracket its place, whether a side was compared, and whether an AND of a BETWEEN is still to come. */
  const open = [{ at: -1, compared: false, between: false }];
  for (const [at, token] of tokens.entries()) {
    const within = open.at(-1) as (typeof open)[number];
    const word = isSign(tokens[at - 1], ".") ? "" : wordOf(token);
    if (isSign(token, "(")) {
      open.push({ at, compared: false, between: false });
    } else if (isSign(token, ")")) {
      const { at: opened } = open.pop() as (typeof open)[number];
      const around = open.at(-1);
      const before = wordOf(tokens[opened - 1]);
      if (around === undefined || !comparing.has(opened) || before === "in" || FUNCTIONS.has(before)) continue;
      if (around.compared) throw refusedBeforeSend(CHAINED);
      around.compared = true;
    } else if (word === "and" && within.between) {
      within.between = false;
    } else if (isSign(token, ",") || BEGINS_EXPRESSION.test(word)) {
      within.compared = false;
    } else if (/^(?:in|like|between|regexp|is)$/.test(word) || isComparison(token)) {
      // Harper knows == and !== too.
      if (isSign(token, "=") && isComparison(tokens[at - 1])) continue;
      if (within.compared) throw refusedBeforeSend(CHAINED);
      within.compared = true;
      within.between = word === "between";
    }
    const isOfIn = wordOf(tokens[within.at - 1]) === "in";
    if (word === "null" && isOfIn) throw refusedBeforeSend(NULL_IN);
    if (word !== "is") continue;
    const [next, last] = [wordOf(tokens[at + 1]), wordOf(tokens[at + 2])];
    if (!/^(?:null|true|false)$/.test(next) && !(next === "not" && last === "null")) throw refusedBeforeSend(IS_VALUE);
  }
}

/** @throws The refusal of a condition of a SELECT that Harper would read as another one. */
export function refuseMisread(tokens: readonly Token[], isBefore54: boolean): void {
  const opened: Within[] = [{ compared: undefined, negated: false }];
  const [turned, comparing] = [turnedAround(tokens), comparingBrackets(tokens)];
  refuseChained(tokens, comparing);
  let isCondition = false;
  for (const [at, token] of tokens.entries()) {
    const within = opened.at(-1) as Within;
    // Behind a point it is a part of a name, which was walked over from its first part.
    const word = isSign(tokens[at - 1], ".") ? "" : wordOf(token);
    if (/^(?:where|having|on|group|order)$/.test(word)) isCondition = !/^(?:group|order)$/.test(word);
    if (word === "case" && isCondition) throw refusedBeforeSend(IN_CASE);
    if (word === "else") throw refusedBeforeSend(CASE_ELSE);
    if (isSign(token, "(")) {
      opened.push({ compared: comparedBehind(tokens, at - 1, within), negated: within.negated });
    } else if (isSign(token, ")")) {
      opened.pop();
    } else if (word === "not" && !OWN_NOT.test(wordOf(tokens[at + 1]))) {
      within.negated = true;
    } else if (word === "and" || word === "or") {
      within.negated = opened.at(-2)?.negated ?? false;
    }
    if (word === "not") refuseNot(tokens, at, turned.get(at), isBefore54);
    if (isBefore54 && isCondition && /^iif?$|^if$/.test(word) && comparing.has(at + 1)) {
      throw refusedBeforeSend(IN_IF);
    }
    if (isBeforeColumn(tokens, at)) throw refusedBeforeSend(COLUMN_FIRST);
    if (token.kind === "text" && isMistaken(tokens, at, within)) throw refusedBeforeSend(takenFor(token.value));
  }
}

/**
 * Holds a SELECT and an INSERT for a server older than 5.4 to texts without a quote inside. A whole value of an INSERT
 * may hold one.
 *
 * @throws That refusal.
 */
export function refuseQuoteInside(tokens: readonly Token[]): void {
  const isInsert = wordOf(tokens[0]) === "insert";
  let depth = 0;
  for (const [at, token] of tokens.entries()) {
    if (isSign(token, "(")) depth += 1;
    else if (isSign(token, ")")) depth -= 1;
    if (token.kind !== "text" || !token.value.includes("'")) continue;
    const [before, behind] = [tokens[at - 1], tokens[at + 1]];
    const begins = isSign(before, "(") || isSign(before, ",");
    if (!isInsert || depth !== 1 || !begins || !(isSign(behind, ",") || isSign(behind, ")"))) {
      throw refusedBeforeSend(QUOTE_INSIDE);
    }
  }
}
