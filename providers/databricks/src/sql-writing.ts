/**
 * The cells of the SQL INSERT export that need their column's type to be written back as something Databricks reads.
 * Studio calls it once for each cell that is not null; an answer of null leaves the cell to Studio's own writer. A cell
 * whose text is not in the form a result has it in is not guessed at: its row is left out and named.
 */
import type { TypedLiteralFunction } from "@libredb/provider-sdk/calls";

const TIME_OF_DAY = String.raw`\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?`;
const TEMPORAL: ReadonlyMap<string, RegExp> = new Map([
  ["DATE", /^[+-]?\d{4,6}-\d{2}-\d{2}$/],
  ["TIMESTAMP", new RegExp(String.raw`^[+-]?\d{4,6}-\d{2}-\d{2}[T ]${TIME_OF_DAY}(?:Z|[+-]\d{2}:\d{2})$`)],
  ["TIMESTAMP_NTZ", new RegExp(String.raw`^[+-]?\d{4,6}-\d{2}-\d{2}[T ]${TIME_OF_DAY}$`)],
]);
const DIGITS_TYPE = /^(?:BIGINT|LONG|DECIMAL|DEC|NUMERIC)(?:\(\d{1,2}(?:, ?-?\d{1,2})?\))?$/;
const DIGITS = /^-?\d{1,64}(?:\.\d{1,64})?$/;
const FLOATING = /^(?:DOUBLE|FLOAT|REAL)$/;
const NOT_FINITE = /^-?(?:NaN|Infinity)$/;
/** The types a result shows as a text that is no literal of theirs. */
const AS_TEXT = /^(?:ARRAY|MAP|STRUCT|VARIANT|OBJECT|INTERVAL|BINARY|GEOGRAPHY|GEOMETRY)\b/;

export const databricksLiteral: TypedLiteralFunction = (value, declared) => {
  if (declared === null) return null;
  const type = declared.trim().toUpperCase();
  const form = TEMPORAL.get(type);
  if (form !== undefined) {
    if (typeof value === "string" && form.test(value)) return `${type} '${value}'`;
    return { unwritable: `a ${type} value that is not in the form a result has it in` };
  }
  const named = AS_TEXT.exec(type)?.[0];
  if (named !== undefined) return { unwritable: `a value of the type ${named}, which a result shows as a text` };
  if (typeof value !== "string") return null;
  if (DIGITS_TYPE.test(type) && DIGITS.test(value)) return value;
  if (FLOATING.test(type) && NOT_FINITE.test(value)) return `CAST('${value}' AS ${type})`;
  return null;
};
