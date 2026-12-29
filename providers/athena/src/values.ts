/**
 * The cells of a result. Every value is text on the wire, with its column's type beside it; a value becomes a number or
 * a boolean only where that loses nothing, and one that does not fit its type stays the text it is.
 */
import type { JsonObject } from "./client";

const INTEGERS: ReadonlySet<string> = new Set(["tinyint", "smallint", "integer", "int", "bigint"]);
const FLOATS: ReadonlySet<string> = new Set(["double", "real", "float"]);

const INTEGER = /^-?\d{1,16}$/;
const FLOAT = /^-?\d{1,32}(?:\.\d{0,32})?(?:[eE][+-]?\d{1,3})?$/;

/** The cell a text of a column of `type` is shown as. */
export function cellOf(text: string, type: string): unknown {
  if (INTEGERS.has(type)) {
    const value = INTEGER.test(text) ? Number(text) : Number.NaN;
    return Number.isSafeInteger(value) ? value : text;
  }
  if (FLOATS.has(type)) {
    const value = FLOAT.test(text) ? Number(text) : Number.NaN;
    return Number.isFinite(value) ? value : text;
  }
  if (type === "boolean") return text === "true" ? true : text === "false" ? false : text;
  return text;
}

/** A column's type as it is shown: a decimal's with its precision and scale. */
export function typeNameOf({ Type, Precision, Scale }: JsonObject): string {
  const type = typeof Type === "string" ? Type : "";
  if (type !== "decimal" || typeof Precision !== "number" || typeof Scale !== "number") return type;
  return `decimal(${Precision},${Scale})`;
}
