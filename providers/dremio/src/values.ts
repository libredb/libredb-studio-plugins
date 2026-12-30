/**
 * The cells of a result and the types above them. A value becomes a number or a boolean only where that loses nothing;
 * one that does not fit its type stays the text it is, and a list or an object is the text the server wrote.
 */
import { isObject, type JsonObject, NotJson, stringAt } from "./answer";

const INTEGERS: ReadonlySet<string> = new Set(["TINYINT", "SMALLINT", "INTEGER", "BIGINT"]);
const FLOATS: ReadonlySet<string> = new Set(["FLOAT", "DOUBLE"]);

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
/** The longest a number with an exponent is written out to. */
const MAX_WRITTEN_OUT = 400;

/** `literal` without its exponent, or as it is where that would be too long to read. */
function writtenOut(literal: string): string {
  const [, sign = "", whole = "", fraction = "", exponent] =
    /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(literal) ?? [];
  if (exponent === undefined) return literal;
  const digits = whole + fraction;
  // Where the point stands, counted from the first digit.
  const point = whole.length + Number(exponent);
  if (Math.abs(point) + digits.length > MAX_WRITTEN_OUT) return literal;
  const padded = point <= 0 ? "0".repeat(1 - point) + digits : digits.padEnd(point, "0");
  const at = Math.max(point, 1);
  const rest = padded.slice(at);
  return `${sign}${padded.slice(0, at).replace(/^0+(?=\d)/, "")}${rest === "" ? "" : `.${rest}`}`;
}

/** The cell the JSON value `literal` of a column of the type `type` is shown as. */
export function cellOf(literal: string, type: string): unknown {
  if (literal === "null") return null;
  const first = literal[0];
  if (first === '"') return stringAt(literal, { start: 0, end: literal.length });
  if (first === "{" || first === "[") return literal;
  if (literal === "true" || literal === "false") return type === "BOOLEAN" ? literal === "true" : literal;
  if (!NUMBER.test(literal)) throw new NotJson();
  if (type === "DECIMAL") return writtenOut(literal);
  const value = Number(literal);
  if (INTEGERS.has(type)) return Number.isSafeInteger(value) && String(value) === literal ? value : literal;
  return FLOATS.has(type) && Number.isFinite(value) ? value : literal;
}

const MAX_TYPE_DEPTH = 4;
const MAX_TYPE_LENGTH = 500;

/** The name of the type `type` states, or an empty text. */
export function typeName(type: unknown): string {
  return isObject(type) && typeof type.name === "string" ? type.name : "";
}

function written(type: unknown, depth: number, left: { length: number }): string {
  const name = typeName(type);
  const { precision, scale, subSchema } = isObject(type) ? type : ({} as JsonObject);
  if (name === "DECIMAL" && Number.isSafeInteger(precision) && Number.isSafeInteger(scale)) {
    return `DECIMAL(${String(precision)},${String(scale)})`;
  }
  if (!Array.isArray(subSchema) || subSchema.length === 0) return name;
  if (depth === MAX_TYPE_DEPTH) return `${name}<...>`;
  const parts: string[] = [];
  for (const each of subSchema as readonly unknown[]) {
    if (left.length <= 0) break;
    const { name: member, type: inner } = isObject(each) ? each : ({} as JsonObject);
    const shown = [typeof member === "string" ? member : "", written(inner, depth + 1, left)].filter(Boolean).join(" ");
    left.length -= shown.length;
    parts.push(shown);
  }
  return `${name}<${parts.join(", ")}>`;
}

/** A type as the head of a column shows it, such as `DECIMAL(38,2)` or `STRUCT<a BIGINT, b LIST<VARCHAR>>`. */
export function typeText(type: unknown): string {
  const text = written(type, 1, { length: MAX_TYPE_LENGTH });
  return text.length > MAX_TYPE_LENGTH ? `${text.slice(0, MAX_TYPE_LENGTH).toWellFormed()}...` : text;
}
