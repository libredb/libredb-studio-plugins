/**
 * The columns of a table as the package shows them, and their values as it answers them. Currency, Decimal and Large
 * Number keep every digit: the first two are texts, the last a `bigint`. A date is a text without a zone, for Access
 * stores none.
 */
import type { Column, Value } from "mdb-reader";
import { CALCULATED, COMPLEX } from "../messages";
import { ReaderFailure } from "./failure";

const DAY_MS = 86_400_000;
/** 1899-12-30, the day 0 of Access. */
const DAY_ZERO = Date.UTC(1899, 11, 30);

/** The type of a column in the words of Access. `is97` is for a file of Access 97, whose texts take one byte a character. */
export function typeOf(column: Column, is97: boolean): string {
  if (column.calculated === true) return CALCULATED;
  switch (column.type) {
    case "boolean":
      return "Yes/No";
    case "byte":
      return "Byte";
    case "integer":
      return "Integer";
    case "long":
      return column.autoLong ? "AutoNumber" : "Long Integer";
    case "bigint":
      return "Large Number";
    case "float":
      return "Single";
    case "double":
      return "Double";
    case "currency":
      return "Currency";
    case "numeric":
      return `Decimal(${column.precision},${column.scale})`;
    case "datetime":
      return "Date/Time";
    case "datetimextended":
      return "Date/Time Extended";
    case "text":
      return `Short Text(${is97 ? column.size : Math.floor(column.size / 2)})`;
    case "memo":
      return "Long Text";
    case "repid":
      return column.autoUUID ? "AutoNumber (GUID)" : "Replication ID";
    case "binary":
      return `Binary(${column.size})`;
    case "ole":
      return "OLE Object";
    case "complex":
      return COMPLEX;
  }
}

/** Whether the package reads a column's values rightly: a calculated one has a form the library does not know. */
export const isReadable = ({ calculated, type, name }: Column): boolean =>
  calculated !== true && type !== "complex" && name !== "__proto__";

/**
 * The number the library read from the four bytes of a Single, with no more digits than it takes to tell it from every
 * other Single: 0.1 and not 0.10000000149011612.
 */
function shortestSingle(value: number): number {
  if (!Number.isFinite(value)) return value;
  for (let digits = 1; digits < 9; digits += 1) {
    const short = Number(value.toPrecision(digits));
    if (Math.fround(short) === value) return short;
  }
  return Number(value.toPrecision(9));
}

/**
 * A date as a text. Access stores one as a number of days whose fraction is the time, which counts forward behind a
 * negative number of days too, while the library counts it backward there. So a date before the day 0 is put together
 * again from its whole days and its time.
 */
function dateText(date: Date): string {
  const since = date.getTime() - DAY_ZERO;
  const moment = since < 0 ? Math.trunc(since / DAY_MS) * DAY_MS + Math.abs(since % DAY_MS) : since;
  const text = new Date(DAY_ZERO + moment).toISOString();
  // A year outside 0 to 9999 has a sign, and Access has no year 0.
  if (!/^\d{4}-/.test(text) || text.startsWith("0000")) throw new ReaderFailure("damaged");
  return text.replace(/(?:\.000)?Z$/, "");
}

const EXTENDED = /^(\d{4})\.(\d\d)\.(\d\d) (\d\d:\d\d:\d\d\.\d{7})00$/;

function extendedText(text: string): string {
  const [, year, month, day, time] = EXTENDED.exec(text) ?? [];
  if (year === undefined || year === "0000") throw new ReaderFailure("damaged");
  return `${year}-${month}-${day}T${time}`;
}

export type Cell = string | number | bigint | boolean | Uint8Array | null;

/** A value of the library as the package answers it. */
export function cellOf(value: Value, type: Column["type"]): Cell {
  if (value === null) return null;
  if (value instanceof Date) return dateText(value);
  if (type === "datetimextended") return extendedText(value as string);
  if (type === "float") return shortestSingle(value as number);
  return value as Cell;
}
