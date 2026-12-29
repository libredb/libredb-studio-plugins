/**
 * The cells of a result. Every value is text on the wire, with its column's type beside it; a value becomes a number or
 * a boolean only where that loses nothing, and one that does not fit its type stays the text it is.
 */

const INTEGERS: ReadonlySet<string> = new Set(["BYTE", "SHORT", "INT", "LONG"]);
const FLOATS: ReadonlySet<string> = new Set(["FLOAT", "DOUBLE"]);

const INTEGER = /^-?\d{1,16}$/;
const FLOAT = /^-?\d{1,32}(?:\.\d{0,32})?(?:[eE][+-]?\d{1,3})?$/;

/** The cell a text of a column of the type named `type` is shown as. */
export function cellOf(text: string, type: string): unknown {
  if (INTEGERS.has(type)) {
    const value = INTEGER.test(text) ? Number(text) : Number.NaN;
    return Number.isSafeInteger(value) ? value : text;
  }
  if (FLOATS.has(type)) {
    const value = FLOAT.test(text) ? Number(text) : Number.NaN;
    return Number.isFinite(value) ? value : text;
  }
  if (type === "BOOLEAN") return text === "true" ? true : text === "false" ? false : text;
  return text;
}
