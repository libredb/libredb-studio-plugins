/** What a catalog answers as the cells that show it. */
import { isRawNumber } from "@libredb/provider-sdk/values";
import type { Figure } from "./answers";
import { isObject } from "./answer";
import type { Row } from "./pages";

/** The most characters of a text that a cell shows. */
export const CELL_CHARACTERS = 262_144;

/** The digits of a number, by which two of them are the same one. */
export const digitsOf = (figure: Figure): string => (isRawNumber(figure) ? figure.rawJSON : String(figure));

/** A number as a cell: the text of its digits where a double would change it. */
export function numberCell(figure: Figure | undefined): number | string | null {
  if (figure === undefined) return null;
  return isRawNumber(figure) ? figure.rawJSON : figure;
}

/** A figure of a summary, which the format writes as a text of digits. */
export function countCell(text: string | undefined): number | string | null {
  if (text === undefined) return null;
  return /^-?\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : text;
}

/** The first and the last millisecond whose year has four digits. */
const FIRST_MS = Date.parse("0001-01-01T00:00:00Z");
const LAST_MS = Date.parse("9999-12-31T23:59:59.999Z");

/** A time in UTC, or its digits where it is none of a year with four of them. */
export function timeCell(figure: Figure | undefined): string | null {
  if (figure === undefined) return null;
  const isTime = typeof figure === "number" && figure >= FIRST_MS && figure <= LAST_MS;
  return isTime ? new Date(figure).toISOString() : digitsOf(figure);
}

/** A default of a column: a value of the table's own, as JSON where it is made of others. */
export function defaultCell(value: unknown): string | number | boolean | null {
  if (value === undefined || value === null) return null;
  if (isRawNumber(value)) return value.rawJSON;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  return JSON.stringify(value);
}

const isLong = (value: unknown): value is string => typeof value === "string" && value.length > CELL_CHARACTERS;

/** The first `CELL_CHARACTERS` of a text, without the half of a character at their end. */
const cutText = (text: string): string => text.slice(0, CELL_CHARACTERS).replace(/[\ud800-\udbff]$/, "");

/** `row` with each text cut at the bound of a cell, a member of an object too, or the row itself where none is longer. */
export function cutRow(row: Row): { readonly row: Row; readonly cut: boolean } {
  let cut = false;
  const cells = row.map((cell) => {
    if (isLong(cell)) {
      cut = true;
      return cutText(cell);
    }
    if (!isObject(cell) || !Object.values(cell).some(isLong)) return cell;
    cut = true;
    return Object.fromEntries(
      Object.entries(cell).map(([name, value]) => [name, isLong(value) ? cutText(value) : value]),
    );
  });
  return cut ? { row: cells, cut } : { row, cut };
}
