/**
 * One term of an answer as a cell. Nothing is rounded: a number is a number of the table where that has the same value
 * as the text the server sent, and the text otherwise.
 */
import { notSparql, SparqlError } from "./errors";

export type Cell = string | number | boolean | null;

const XSD = "http://www.w3.org/2001/XMLSchema#";
const NUMBERS: ReadonlySet<string> = new Set(
  [
    ...["integer", "long", "int", "short", "byte", "nonNegativeInteger", "positiveInteger", "nonPositiveInteger"],
    ...[
      "negativeInteger",
      "unsignedLong",
      "unsignedInt",
      "unsignedShort",
      "unsignedByte",
      "decimal",
      "double",
      "float",
    ],
  ].map((name) => `${XSD}${name}`),
);
/** How deep a triple that is a term may hold another. */
const MAX_LEVELS = 8;
const TOO_DEEP = `A triple nests deeper than ${MAX_LEVELS} levels, the most this provider reads.`;

const DECIMAL = /^([+-]?)([0-9]*)\.?([0-9]*)(?:[eE]([+-]?[0-9]{1,9}))?$/;
/** Longer than any text that has the same value as a number, but for zeros that say nothing. */
const MAX_NUMBER_LENGTH = 400;

/** The digits of a decimal text and its power of ten, one way for each value; undefined for a text that is none. */
function decimal(text: string): string | undefined {
  const [, sign, whole = "", part = "", power = "0"] = DECIMAL.exec(text) ?? [];
  if (sign === undefined || whole + part === "") return undefined;
  const all = (whole + part).replace(/^0+/, "");
  let end = all.length;
  while (end > 0 && all[end - 1] === "0") end -= 1;
  if (end === 0) return "0";
  return `${sign === "-" ? "-" : ""}${all.slice(0, end)}e${Number(power) - part.length + (all.length - end)}`;
}

/** `text` as the number of the same value, and as it stands where there is none. */
export function numberOf(text: string): number | string {
  if (text.length > MAX_NUMBER_LENGTH) return text;
  const value = decimal(text);
  const number = Number(text);
  if (value === undefined || !Number.isFinite(number) || value !== decimal(String(number))) return text;
  // Without the sign of a zero, which a table has no use for.
  return number + 0;
}

/** The cell of a literal: `text` of `datatype`, or of none. */
export function cellOfText(text: string, datatype: string | undefined): Cell {
  if (datatype === undefined) return text;
  if (datatype === `${XSD}boolean`) {
    if (text === "true" || text === "1") return true;
    return text === "false" || text === "0" ? false : text;
  }
  return NUMBERS.has(datatype) ? numberOf(text) : text;
}

/** The short name of a data type as a column's type: what stands behind the last `#` or `/` of its address. */
export const localName = (address: string): string => /[^#/]+$/.exec(address)?.[0] ?? address;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const IN_ADDRESS = /[\u0000-\u0020<>"{}|^`\\]/g;
const IN_TEXT: Readonly<Record<string, string>> = { '"': '\\"', "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t" };

const addressText = (address: string): string =>
  `<${address.replace(IN_ADDRESS, (sign) => `\\u${sign.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`)}>`;

const optionalText = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** A term as N-Triples writes it. */
function written(term: unknown, level: number): string {
  if (!isRecord(term)) throw notSparql();
  const { type, value } = term;
  if (type === "triple") {
    if (level > MAX_LEVELS) throw new SparqlError("byte-budget-refusal", TOO_DEEP);
    if (!isRecord(value)) throw notSparql();
    const parts = [value.subject, value.predicate, value.object].map((part) => written(part, level + 1));
    return `<<( ${parts.join(" ")} )>>`;
  }
  if (typeof value !== "string") throw notSparql();
  if (type === "uri") return addressText(value);
  if (type === "bnode") return `_:${value}`;
  const quoted = `"${value.replace(/["\\\n\r\t]/g, (sign) => IN_TEXT[sign] as string)}"`;
  const language = optionalText(term["xml:lang"]);
  const direction = optionalText(term["its:dir"]);
  const datatype = optionalText(term.datatype);
  if (language !== undefined) return `${quoted}@${language}${direction === undefined ? "" : `--${direction}`}`;
  return datatype === undefined ? quoted : `${quoted}^^${addressText(datatype)}`;
}

/** The cell of a term as the JSON of the protocol holds it. */
export function valueOf(term: unknown): Cell {
  if (!isRecord(term)) throw notSparql();
  const { type, value } = term;
  if (type === "triple") return written(term, 1);
  if (typeof value !== "string") throw notSparql();
  switch (type) {
    case "uri":
      return value;
    case "bnode":
      return `_:${value}`;
    case "literal":
    case "typed-literal":
      return cellOfText(value, optionalText(term.datatype));
    default:
      throw notSparql();
  }
}

/** What kind of value a term is, in the word a column's type is given in. */
export function typeOf(term: unknown): string {
  const { type, datatype } = isRecord(term) ? term : {};
  if (type === "uri") return "IRI";
  if (type === "bnode") return "blank node";
  if (type === "triple") return "triple";
  return typeof datatype === "string" ? localName(datatype) : "string";
}

/** The type of a column whose first values are of these, undefined for a row without a value. */
export function columnType(types: readonly (string | undefined)[]): string {
  const [first, ...others] = new Set(types.filter((type) => type !== undefined));
  return others.length > 0 ? "mixed" : (first ?? "string");
}
