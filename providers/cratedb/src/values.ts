/**
 * How a cell arrives. The server names the type of each column by a number and writes its values as JSON: a time as a
 * whole number, and a number past 2^53 with all of its digits, which stay as text. NaN and the infinities are texts.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { isRawNumber, numbersAsTexts } from "@libredb/provider-sdk/values";
import type { HeadColumn } from "./answer";
import { WRITTEN } from "./times";

export type Converter = (cell: unknown) => unknown;

const NUMERIC = 22;
const ARRAY = 100;
/** The names of the types, as the server's catalog writes them, by the numbers of its HTTP interface. */
const NAMES: Readonly<Record<number, string>> = Object.freeze({
  0: "undefined",
  2: '"char"',
  3: "boolean",
  4: "text",
  5: "ip",
  6: "double precision",
  7: "real",
  8: "smallint",
  9: "integer",
  10: "bigint",
  11: "timestamp with time zone",
  12: "object",
  13: "geo_point",
  14: "geo_shape",
  15: "timestamp without time zone",
  17: "interval",
  18: "record",
  19: "regproc",
  20: "time with time zone",
  21: "oidvector",
  [NUMERIC]: "numeric",
  23: "regclass",
  24: "date",
  25: "bit",
  26: "json",
  27: "character",
  28: "float_vector",
  29: "uuid",
  30: "regtype",
});

/** The number of a type that is no list, and of how many lists around it. */
function innermost(type: unknown): { readonly id: number; readonly lists: number } {
  let [inner, lists] = [type, 0];
  while (Array.isArray(inner) && inner.length === 2 && inner[0] === ARRAY) [inner, lists] = [inner[1], lists + 1];
  return { id: typeof inner === "number" ? inner : -1, lists };
}

export function typeName(type: unknown): string {
  const { id, lists } = innermost(type);
  return `${NAMES[id] ?? `type ${id}`}${"_array".repeat(lists)}`;
}

const isFloat = (id: number): boolean => id === 6 || id === 7;
const float: Converter = (cell) => (isRawNumber(cell) ? Number(cell.rawJSON) : cell);

function ofType(id: number): Converter {
  if (isFloat(id)) return float;
  const write = WRITTEN[id];
  return write === undefined ? numbersAsTexts : (cell) => write(cell) ?? numbersAsTexts(cell);
}

/** `convert` for each item of a list, through as many lists as stand around an item. */
function inLists(convert: Converter, lists: number): Converter {
  if (lists === 0) return convert;
  const inner = inLists(convert, lists - 1);
  // A list of very many items stays the text it came as.
  return (cell) => (Array.isArray(cell) ? cell.map(inner) : cell);
}

export function convertersOf(columns: readonly HeadColumn[]): readonly Converter[] {
  return columns.map(({ type }) => {
    const { id, lists } = innermost(type);
    return inLists(ofType(id), lists);
  });
}

/** The places of the columns whose numbers are texts, since they keep the digits they are written with. */
export function numericPlaces(columns: readonly HeadColumn[]): ReadonlySet<number> {
  return new Set(columns.flatMap(({ type }, at) => (innermost(type).id === NUMERIC ? [at] : [])));
}

export function columnsOf(columns: readonly HeadColumn[]): readonly Column[] {
  const names = uniqueFieldNames(columns.map(({ name }) => name));
  return columns.map(({ type }, at) => ({ name: names[at] as string, type: typeName(type) }));
}
