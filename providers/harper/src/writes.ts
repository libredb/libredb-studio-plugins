/**
 * The one form of an UPDATE and a DELETE that this package sends. A condition that Harper compares in its own way
 * changes rows its text does not name, and nothing brings them back. So the form holds what was compared with the rows
 * it names, on both releases and over rows of every type, and every other one is refused with what to write instead.
 */
import { doubleKeepsDigits } from "@libredb/provider-sdk/values";
import { isObject, memberAt, textOf } from "./answer";
import { notHarper, refusedBeforeSend } from "./errors";
import type { Table } from "./gate";
import { shownSentence } from "./shown";
import { inBackticks, isName, isSign, STANDS_FOR_VALUE, type Token, wordOf } from "./texts";

type ValueKind = "number" | "text" | "truth" | "null";

interface Value {
  readonly kind: ValueKind;
  readonly text: string;
}

interface Condition {
  readonly column: string;
  /** The sign between the column and its value, or `in`. */
  readonly sign: string;
  readonly values: readonly Value[];
}

interface Setting {
  readonly column: string;
  /** The column whose value it takes, or undefined for a value of the statement. */
  readonly from: string | undefined;
}

/** What an UPDATE or a DELETE compares, and what an UPDATE sets. */
export interface Write extends Table {
  readonly conditions: readonly Condition[];
  readonly sets: readonly Setting[];
  /** Whether a value of it is a negative number. */
  readonly hasNegative: boolean;
}

const BY_KEY = "Find the other rows with a SELECT and write them by their key.";
const WHERE_FORM = `The WHERE of an UPDATE and a DELETE holds column = value and column IN (values), with AND between them and no brackets around them, or one comparison of a numeric column with <, >, <= or >=. ${BY_KEY}`;
const ORDER_ALONE = `Beside another condition Harper may take a missing value for 0, so in an UPDATE and a DELETE a condition with <, >, <= or >= stands alone. ${BY_KEY}`;
const VALUE_TWICE = "In an UPDATE and a DELETE name each value of an IN once.";
const NAMED_TWICE =
  "In an UPDATE and a DELETE each column stands in one condition. Name it once, with IN for several values.";
const KEY_ALONE =
  "In an UPDATE and a DELETE the condition of a key of the type BigInt, or of a key that is a text such as 'true' or 'null', stands alone.";
const SET_FORM =
  "Behind SET and behind each comma of it stands column = value or column = other_column. A number is written with a point, as in 1.5. Read what is to be computed with a SELECT and write each value by the key.";
const BARE_COLUMN =
  "Harper may read a name in backticks behind the = of a SET as another one. Name the column without backticks, or read its value with a SELECT and write that.";
const QUOTE_INSIDE =
  "This package sends a WHERE with a quote inside a text to Harper 5.4 and newer alone. Name the row by a value without one.";
const SETS_KEY =
  "Harper keeps the key of a row, and an UPDATE that sets it writes to the row that has the new one. INSERT a row with the new key and DELETE the old one.";
const BY_KEY_ALONE = `Where the key of a table may be a number or a text, an UPDATE and a DELETE with a negative number, or with no condition on a column that has an index, name the row by its key alone. ${BY_KEY}`;
const WITHOUT_DATABASE = "An UPDATE, and a DELETE with a condition, name their table as database.table.";
/** The longest text Harper finds a key by. It stores longer ones, and says of each that no row has it. */
const MAX_KEY = 256;
const LONG_KEY = `Harper finds no row by a key of more than ${MAX_KEY} characters. Name the row by another column.`;

/** A date with a time and a zone, which Harper compares as one. */
const DATE = /^\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:[+-][0-2]\d:[0-5]\d|Z)$/;
const CONSTANT = /^(?:true|false|null|undefined|nan)$/i;

/** Whether Harper may compare a text as the number it looks like. */
const isNumeric = (text: string): boolean => text.trim() !== "" && !Number.isNaN(Number(text));
/** Whether Harper may compare a text as another value than a text. */
const isAnother = (text: string): boolean => CONSTANT.test(text) || DATE.test(text) || isNumeric(text);

/** The value that begins at `at` and the place behind it. */
function valueAt(tokens: readonly Token[], at: number): { readonly value: Value; readonly behind: number } | undefined {
  const token = tokens[at];
  if (token?.kind === "number" || token?.kind === "text") {
    return { value: { kind: token.kind, text: token.value }, behind: at + 1 };
  }
  const word = wordOf(token);
  if (word === "null") return { value: { kind: "null", text: word }, behind: at + 1 };
  if (word === "true" || word === "false") return { value: { kind: "truth", text: word }, behind: at + 1 };
  const number = tokens[at + 1];
  if (!isSign(token, "-") || number?.kind !== "number") return undefined;
  return { value: { kind: "number", text: `-${number.value}` }, behind: at + 2 };
}

/** @throws The refusal of a word that Harper reads as a value where a column stands: each row may then fit. */
function refuseConstant(column: Token): void {
  if (STANDS_FOR_VALUE.test(wordOf(column))) throw refusedBeforeSend(inBackticks(column.value));
}

/** The columns the SET at `set` names, and the place behind them. */
function setsAt(tokens: readonly Token[], set: number): { readonly sets: readonly Setting[]; readonly behind: number } {
  const sets: Setting[] = [];
  for (let at = set; ;) {
    if (!isName(tokens[at + 1]) || !isSign(tokens[at + 2], "=")) throw refusedBeforeSend(SET_FORM);
    refuseConstant(tokens[at + 1] as Token);
    const value = valueAt(tokens, at + 3);
    const other = value === undefined && isName(tokens[at + 3]) ? tokens[at + 3] : undefined;
    if (other?.kind === "name") throw refusedBeforeSend(BARE_COLUMN);
    if (other !== undefined && STANDS_FOR_VALUE.test(wordOf(other))) {
      throw refusedBeforeSend(
        `${other.value} is a word of SQL here. Behind the = of a SET write the time itself, in quotes.`,
      );
    }
    const from = other?.value;
    sets.push({ column: (tokens[at + 1] as Token).value, from });
    const behind = value?.behind ?? (from === undefined ? undefined : at + 4);
    if (behind !== undefined && (behind === tokens.length || wordOf(tokens[behind]) === "where")) {
      return { sets, behind };
    }
    if (behind === undefined || !isSign(tokens[behind], ",")) throw refusedBeforeSend(SET_FORM);
    at = behind;
  }
}

/** The values in the brackets that open at `at`, and the place behind them. */
function listAt(tokens: readonly Token[], at: number): { readonly values: readonly Value[]; readonly behind: number } {
  const values: Value[] = [];
  let next = at;
  do {
    const found = valueAt(tokens, next + 1);
    if (found === undefined) throw refusedBeforeSend(WHERE_FORM);
    values.push(found.value);
    next = found.behind;
  } while (isSign(tokens[next], ","));
  if (!isSign(tokens[at], "(") || !isSign(tokens[next], ")")) throw refusedBeforeSend(WHERE_FORM);
  const different = new Set(values.map(({ kind, text }) => (kind === "number" ? Number(text) : `${kind} ${text}`)));
  if (different.size < values.length) throw refusedBeforeSend(VALUE_TWICE);
  return { values, behind: next + 1 };
}

/** The conditions behind the WHERE at `where`. */
function conditionsAt(tokens: readonly Token[], where: number): readonly Condition[] {
  const conditions: Condition[] = [];
  for (let at = where; at < tokens.length;) {
    const [column, sign] = [tokens[at + 1], tokens[at + 2]];
    const isIn = wordOf(sign) === "in";
    if (!isName(column) || !(isIn || (sign?.kind === "sign" && /^(?:[=<>]|<=|>=)$/.test(sign.value)))) {
      throw refusedBeforeSend(WHERE_FORM);
    }
    refuseConstant(column as Token);
    const one = isIn ? undefined : valueAt(tokens, at + 3);
    if (!isIn && one === undefined) throw refusedBeforeSend(WHERE_FORM);
    const { values, behind } = one === undefined ? listAt(tokens, at + 3) : { values: [one.value], behind: one.behind };
    if (values.some(({ kind }) => kind === "null")) throw refusedBeforeSend(WHERE_FORM);
    conditions.push({ column: (column as Token).value, sign: isIn ? "in" : (sign as Token).value, values });
    if (behind < tokens.length && wordOf(tokens[behind]) !== "and") throw refusedBeforeSend(WHERE_FORM);
    at = behind;
  }
  if (conditions.length > 1 && conditions.some(({ sign }) => /^[<>]/.test(sign))) throw refusedBeforeSend(ORDER_ALONE);
  if (new Set(conditions.map(({ column }) => column)).size < conditions.length) throw refusedBeforeSend(NAMED_TWICE);
  return conditions;
}

/**
 * Reads the UPDATE or the DELETE of `table`, whose name ends in front of `at`.
 *
 * @throws The refusal of any other form than the one above.
 */
export function writeOf(tokens: readonly Token[], table: Table, at: number, isBefore54: boolean): Write {
  const { sets, behind } = wordOf(tokens[at]) === "set" ? setsAt(tokens, at) : { sets: [], behind: at };
  const conditions = conditionsAt(tokens, behind);
  const hasQuote = conditions.some(({ values }) =>
    values.some(({ kind, text }) => kind === "text" && text.includes("'")),
  );
  if (isBefore54 && hasQuote) throw refusedBeforeSend(QUOTE_INSIDE);
  if (conditions.length + sets.length > 0 && table.database === undefined) throw refusedBeforeSend(WITHOUT_DATABASE);
  return { ...table, conditions, sets, hasNegative: tokens.some((token) => isSign(token, "-")) };
}

const NUMERIC = /^(?:Int|Long|Float)$/;
const TEXTUAL = /^(?:String|ID)$/;
/** The types of a key that is a number in every row, or a text in every row. */
const ONE_KIND = /^(?:Int|Long|Float|String|ID)$/;
/** The type of a column whose values may be of any, and which Harper may compare by what they look like. */
const ANY = "Any";
/** The type whose larger numbers stand in quotes. */
const BIG = "BigInt";

interface Column {
  readonly isKey: boolean;
  /** The type the server says, or undefined where it knows none and has an index on every column. */
  readonly type: string | undefined;
}

/** Whether Harper finds the rows that hold the value of `condition`, and no other. */
function isExact({ sign, values }: Condition, { isKey, type }: Column): boolean {
  const are = (kind: ValueKind): boolean => values.every((value) => value.kind === kind);
  const lookLike = (test: (text: string) => boolean): boolean => values.some(({ text }) => test(text));
  if (type !== undefined && NUMERIC.test(type) && are("number")) return true;
  if (sign !== "=" && sign !== "in") return false;
  // Harper takes an empty text for no value in a key and in an ID.
  if ((isKey || type === "ID") && lookLike((text) => text === "")) return false;
  if (are("text") && (type === undefined || TEXTUAL.test(type))) {
    if (sign === "in") return !lookLike(isAnother);
    return isKey || !lookLike((text) => CONSTANT.test(text));
  }
  if (sign === "in") return false;
  if (isKey && type === BIG) {
    return are("number") || (are("text") && !lookLike((text) => !/^-?\d+$/.test(text) || doubleKeepsDigits(text)));
  }
  if (isKey && type === ANY) return are("number") || (are("text") && !lookLike(isAnother));
  return type === undefined ? are("number") || are("truth") : type === "Boolean" && are("truth");
}

/** Whether the key of the table is a number in every row, or a text in every row. */
export function hasKeyOfOneKind(described: unknown): boolean {
  const [attributes, key] = [memberAt(described, "attributes"), memberAt(described, "primary_key")];
  const attribute = Array.isArray(attributes)
    ? attributes.find((each) => memberAt(each, "attribute") === key)
    : undefined;
  return ONE_KIND.test(textOf(memberAt(attribute, "type")) ?? "");
}

/** What is said of a condition that is not sent. */
function unfit(column: string, { isKey, type }: Column): Error {
  const known = type === undefined ? "of a table without types" : `of the type ${type}`;
  const why = isKey
    ? "the key, and Harper may find another row by this condition than it names, or none. Compare it by = with one value of its type"
    : "a column, and Harper may find other rows by this condition than it names. Find the rows with a SELECT and write them by the key";
  return refusedBeforeSend(shownSentence(`${column.slice(0, 80)} ${known} is ${why}.`));
}

/** What is said of a name that is no column of the table. A SET of one would write nothing in the place of a value. */
const unknown = (column: string): Error =>
  refusedBeforeSend(
    shownSentence(
      `Harper lists no column ${column.slice(0, 80)} of this table. It compares names by case. A text stands in quotes.`,
    ),
  );

/**
 * Holds a write to its table as the server describes it: the conditions to the types, what is read to the columns, and
 * what is set to the key.
 *
 * @throws The refusal of a write that may change other rows.
 */
export function refuseUnfit({ conditions, sets, hasNegative }: Write, described: unknown): void {
  const [attributes, key] = [memberAt(described, "attributes"), textOf(memberAt(described, "primary_key"))];
  if (!Array.isArray(attributes) || !attributes.every(isObject) || key === undefined) throw notHarper();
  const attributeOf = (column: string) => attributes.find((each) => memberAt(each, "attribute") === column);
  for (const { column, from } of sets) {
    if (column === key) throw refusedBeforeSend(SETS_KEY);
    if (from !== undefined && attributeOf(from) === undefined) throw unknown(from);
  }
  const isTyped = memberAt(described, "schema_defined") !== false;
  for (const condition of conditions) {
    const attribute = attributeOf(condition.column);
    if (attribute === undefined) throw unknown(condition.column);
    const isKey = condition.column === key;
    const isFree = !isTyped && (isKey || memberAt(attribute, "indexed") === true);
    const column = { isKey, type: textOf(memberAt(attribute, "type")) ?? (isFree ? undefined : ANY) };
    if (!isExact(condition, column)) throw unfit(condition.column, column);
    if (isKey && condition.values.some(({ text }) => text.replaceAll("''", "'").length > MAX_KEY))
      throw refusedBeforeSend(LONG_KEY);
    const isAlone =
      column.type === BIG || condition.values.some(({ kind, text }) => kind === "text" && CONSTANT.test(text));
    if (isKey && isAlone && conditions.length > 1) throw refusedBeforeSend(KEY_ALONE);
  }
  if (conditions.length === 0 || hasKeyOfOneKind(described)) return;
  // Rows whose keys are 5 and '5' are told apart by the key alone, or by an index and without a negative number.
  const isByKeyAlone = conditions.length === 1 && conditions[0]?.column === key;
  const hasIndex = conditions.some(({ column }) => column === key || memberAt(attributeOf(column), "indexed") === true);
  if (!isByKeyAlone && (hasNegative || !hasIndex)) throw refusedBeforeSend(BY_KEY_ALONE);
}
