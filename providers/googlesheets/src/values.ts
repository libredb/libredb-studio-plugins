/**
 * A cell as a value: what Google stored or computed (`effectiveValue`), read with its number format alone.
 * Each cell keeps its own type, whatever its column holds, and nothing is guessed: a number without a date format is a
 * number. A cell without a value is null.
 */
import type { JsonObject } from "./client";
import { dateText, timeText } from "./dates";
import { isObject } from "./json";
import type { Show } from "./operations";
import { notGoogle } from "./refusals";

export type Value = string | number | boolean | null;
/** What a column of the tree says of the values below it. */
export type ValueType = "text" | "number" | "currency" | "percent" | "boolean" | "date" | "datetime" | "time" | "error";

const ERROR_WORDS: ReadonlyMap<unknown, string> = new Map([
  ["ERROR", "#ERROR!"],
  ["NULL_VALUE", "#NULL!"],
  ["DIVIDE_BY_ZERO", "#DIV/0!"],
  ["VALUE", "#VALUE!"],
  ["REF", "#REF!"],
  ["NAME", "#NAME?"],
  ["NUM", "#NUM!"],
  ["N_A", "#N/A"],
  ["LOADING", "Loading..."],
]);
const OTHER_ERROR = "#ERROR!";
/** How JSON writes a number it has no form for. */
const NOT_FINITE: readonly unknown[] = ["NaN", "Infinity", "-Infinity"];

/** The one member of a cell's value, or undefined for a cell without one. */
function stored(cell: JsonObject | undefined): readonly [string, unknown] | undefined {
  const value = cell?.effectiveValue;
  if (value === undefined) return undefined;
  if (!isObject(value)) throw notGoogle();
  let only: string | undefined;
  for (const name in value) {
    if (only !== undefined) throw notGoogle();
    only = name;
  }
  return only === undefined ? undefined : [only, value[only]];
}

const NUMBER_TYPES: ReadonlyMap<unknown, ValueType> = new Map([
  ["DATE", "date"],
  ["DATE_TIME", "datetime"],
  ["TIME", "time"],
  ["CURRENCY", "currency"],
  ["PERCENT", "percent"],
]);
/** What a pattern shows as it stands: a text in quotes, an escaped sign and the sign of a currency. */
const LITERAL = /"[^"]*"?|\\.|\[\$[^\]]*\]?/g;
/** Hours, minutes or seconds that are counted on past a day, an hour or a minute. */
const RAN = /\[(?:h+|m+|s+)\]/i;

/**
 * What a number is shown as. A pattern such as `[h]:mm` is a time that ran, whatever type Google gives it; any other
 * time of a day or more is a date and its time, of which the sheet shows the time alone.
 */
function numberType(value: unknown, cell: JsonObject): ValueType {
  const format = isObject(cell.effectiveFormat) ? cell.effectiveFormat.numberFormat : undefined;
  if (!isObject(format)) return "number";
  const { type, pattern } = format;
  if (typeof pattern === "string" && RAN.test(pattern.replaceAll(LITERAL, ""))) return "time";
  const known = NUMBER_TYPES.get(type) ?? "number";
  return known === "time" && typeof value === "number" && Math.abs(value) >= 1 ? "datetime" : known;
}

function numberOf(value: unknown, cell: JsonObject): Value {
  if (typeof value !== "number") {
    if (NOT_FINITE.includes(value)) return value as string;
    throw notGoogle();
  }
  // JSON has numbers that no double holds.
  if (!Number.isFinite(value)) throw notGoogle();
  switch (numberType(value, cell)) {
    case "date":
      return dateText(value, false) ?? value;
    case "datetime":
      return dateText(value, true) ?? value;
    case "time":
      return timeText(value) ?? value;
    default:
      return value;
  }
}

/** The value of a cell. */
export function valueOf(cell: JsonObject | undefined): Value {
  const only = stored(cell);
  if (only === undefined || cell === undefined) return null;
  const [kind, value] = only;
  if (kind === "numberValue") return numberOf(value, cell);
  if (kind === "stringValue" && typeof value === "string") return value;
  if (kind === "boolValue" && typeof value === "boolean") return value;
  if (kind === "errorValue" && isObject(value)) return ERROR_WORDS.get(value.type) ?? OTHER_ERROR;
  throw notGoogle();
}

/** A cell as a request wants it: its value, the formula behind it, or the text Google shows for it. */
export function shownOf(cell: JsonObject | undefined, show: Show): Value {
  if (cell === undefined || show === "values") return valueOf(cell);
  if (show === "text") {
    const { formattedValue = null } = cell;
    if (formattedValue !== null && typeof formattedValue !== "string") throw notGoogle();
    return formattedValue;
  }
  const { userEnteredValue } = cell;
  const formula = isObject(userEnteredValue) ? userEnteredValue.formulaValue : undefined;
  if (formula === undefined) return valueOf(cell);
  if (typeof formula !== "string") throw notGoogle();
  return formula;
}

/** Whether a cell's value is an error of its formula, or was not computed yet. */
export function faultOf(cell: JsonObject | undefined): "error" | "loading" | undefined {
  const value = cell?.effectiveValue;
  if (!isObject(value) || value.errorValue === undefined) return undefined;
  return isObject(value.errorValue) && value.errorValue.type === "LOADING" ? "loading" : "error";
}

/** The type of a cell, or undefined for one without a value. */
export function typeOf(cell: JsonObject | undefined): ValueType | undefined {
  const only = stored(cell);
  if (only === undefined || cell === undefined) return undefined;
  if (only[0] === "numberValue") return numberType(only[1], cell);
  if (only[0] === "stringValue") return "text";
  return only[0] === "boolValue" ? "boolean" : "error";
}
