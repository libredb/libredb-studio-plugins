/**
 * How a cell arrives. The server writes a value as the column's declared type says, and what it writes is shown as it
 * is: a number with every digit, and a blob, which comes as a list of its bytes, as bytes. Nothing the server rewrote
 * is turned back, so a result with such values says so.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { ExactNumber, type Outcome } from "./answer";
import { notRqlite } from "./errors";
import { shownSentence } from "./shown";

type Table = Extract<Outcome, { readonly columns: readonly string[] }>;

export interface Shown {
  readonly columns: readonly Column[];
  readonly rows: readonly (readonly unknown[])[];
  readonly notices: readonly string[];
}

/** A number a JavaScript number does not hold: an integer of SQLite's as one, and any other as its digits. */
function exactly({ digits }: ExactNumber): bigint | string {
  if (!/^-?\d{1,19}$/.test(digits)) return digits;
  const integer = BigInt(digits);
  return BigInt.asIntN(64, integer) === integer ? integer : digits;
}

const isByte = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 255;

function cellOf(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof ExactNumber) return exactly(value);
  if (!Array.isArray(value) || !value.every(isByte)) throw notRqlite();
  return Uint8Array.from(value);
}

/** The declared types whose values the server rewrites. */
const DATE_TYPES: ReadonlySet<string> = new Set(["date", "datetime", "timestamp"]);
/** What the server sends for a value of such a column that it does not read as a date. */
const NO_DATE = "0001-01-01T00:00:00Z";
const MAY_BE_NO_DATE = `${NO_DATE} may stand for a text that is no date.`;
/** The most columns a notice names, and the most characters of each name. */
const MAX_NAMED = 3;
const MAX_NAME = 60;

function namesOf(names: readonly string[]): string {
  const shown = names
    .slice(0, MAX_NAMED)
    .map((name) => (name.length > MAX_NAME ? `${name.slice(0, MAX_NAME)}...` : name));
  const more = names.length - shown.length;
  return `${shown.join(", ")}${more === 0 ? "" : ` and ${more.toLocaleString("en-US")} more`}`;
}

/** What to say of the columns that are declared as dates, where there is a row. */
function dateNotice({ columns, types, values }: Table): string | undefined {
  const dates = types.flatMap((type, at) => (DATE_TYPES.has(type) ? [at] : []));
  if (dates.length === 0 || values.length === 0) return undefined;
  const names = namesOf(dates.map((at) => columns[at] as string));
  const form = `rqlite sends the dates of ${names} in a form of its own. CAST(column AS TEXT) shows what is stored.`;
  return shownSentence(
    values.some((row) => dates.some((at) => row[at] === NO_DATE)) ? `${form} ${MAY_BE_NO_DATE}` : form,
  );
}

export function shownRows(table: Table): Shown {
  const names = uniqueFieldNames(table.columns);
  const notice = dateNotice(table);
  return {
    columns: table.types.map((type, at) => ({ name: names[at] as string, ...(type === "" ? {} : { type }) })),
    rows: table.values.map((row) => row.map(cellOf)),
    notices: notice === undefined ? [] : [notice],
  };
}
