/**
 * How a cell arrives. A number stands in the answer as the server wrote its digits: it becomes a number where that keeps
 * a whole one, and stays a text where it does not. Every other cell is a text already.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";

export interface AnswerColumn {
  readonly name: string;
  /** The server's word for what the column holds. */
  readonly type: string;
}

/** What the server writes for a float that is no JSON number. */
const NOT_FINITE: Readonly<Record<string, string>> = { inf: "inf", "-inf": "-inf", nan: "nan", "-nan": "nan" };
const WHOLE = /^-?\d+$/;
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const ROUNDED = new Set(["float", "double", "decimal"]);

/** The cell for a bare `word` of the answer, or undefined where it is none. */
export function cellOf(word: string, type: string): number | string | null | undefined {
  if (word === "null") return null;
  if (Object.hasOwn(NOT_FINITE, word)) return NOT_FINITE[word];
  if (!NUMBER.test(word)) return undefined;
  const value = Number(word);
  if (WHOLE.test(word) && !ROUNDED.has(type)) return Number.isSafeInteger(value) ? value : word;
  return Number.isFinite(value) ? value : word;
}

const SHOWN: Readonly<Record<string, string>> = { "long long": "bigint", long: "integer" };
const TYPE = /^[a-z ]{1,40}$/;

export function columnsOf(columns: readonly AnswerColumn[]): readonly Column[] {
  const names = uniqueFieldNames(columns.map(({ name }) => name));
  return columns.map(({ type }, at) => ({
    name: names[at] as string,
    type: Object.hasOwn(SHOWN, type) ? (SHOWN[type] as string) : TYPE.test(type) ? type : "unknown",
  }));
}
