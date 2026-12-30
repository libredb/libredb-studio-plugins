/**
 * The cells of the SQL INSERT export that need their column's type to be written back. Studio calls it once for each
 * cell that is not null; an answer of null leaves the cell to Studio's own writer.
 *
 * The server knows no word `true`, takes a quoted date for a column of dates as no date, and has no literal for bytes.
 */
import type { TypedLiteralFunction } from "@libredb/provider-sdk/calls";

const CAST_FROM: ReadonlyMap<string, RegExp> = new Map([
  ["DATE", /^\d{4}-\d{2}-\d{2}$/],
  ["TIME", /^\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?$/],
]);
const BYTES = /^(?:LONG)?(?:VAR)?BINARY\b/;

export const irisLiteral: TypedLiteralFunction = (value, declared) => {
  if (typeof value === "boolean") return value ? "1" : "0";
  const type = declared?.trim().toUpperCase() ?? "";
  if (BYTES.test(type)) return { unwritable: "a binary value" };
  const form = CAST_FROM.get(type);
  return typeof value === "string" && form?.test(value) === true ? `CAST('${value}' AS ${type})` : null;
};

/** The functions the manifest names, which Studio calls on its server and never through the record. */
export const IRIS_FUNCTIONS = Object.freeze({ iris: Object.freeze({ irisLiteral }) });
