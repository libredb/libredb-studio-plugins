/**
 * How a cell arrives. The server is asked for decimals and numbers that are none as texts, and writes whole numbers as
 * numbers: one that a JavaScript number cannot hold is read as its digits, also inside of a list, a map and a JSON
 * value, where a number so stays apart from a text. Everything else is as sent: a time and a UUID are texts.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { numbersAsTexts, parseExact, repeatsAKey } from "@libredb/provider-sdk/values";
import { figureOf, type HeadColumn, isObject, parsed } from "./answer";

type Converter = (cell: unknown) => unknown;

const asSent: Converter = (cell) => cell;
/** A whole number of at least 2^53 that is a float's comes as its digits, and is one that a number holds all the same. */
const asFloat: Converter = (cell) => {
  if (typeof cell === "string") return /^-?\d+$/.test(cell) ? Number(cell) : cell;
  if (Array.isArray(cell)) return cell.map(asFloat);
  return isObject(cell) ? Object.fromEntries(Object.entries(cell).map(([name, each]) => [name, asFloat(each)])) : cell;
};
const asNumber: Converter = (cell) => (typeof cell === "string" ? (figureOf(cell) ?? cell) : cell);

/** A type without the words that say it may be null or is stored by its few values: one of each at most. */
export function bareType(type: string): string {
  let bare = type;
  for (const word of ["low_cardinality(", "nullable("]) {
    if (bare.startsWith(word) && bare.endsWith(")")) bare = bare.slice(word.length, -1);
  }
  return bare;
}

/** A float, or a list or a map of nothing but floats. */
const FLOATS = /^(?:(?:array|nullable|low_cardinality)\(|map\([^(),]{1,100}, ){0,20}float(?:32|64)\){0,20}$/;

export function convertersOf(columns: readonly HeadColumn[]): readonly Converter[] {
  return columns.map(({ type }) => {
    if (FLOATS.test(type)) return asFloat;
    return /^u?int64$/.test(bareType(type)) ? asNumber : asSent;
  });
}

export function columnsOf(columns: readonly HeadColumn[]): readonly Column[] {
  const names = uniqueFieldNames(columns.map(({ name }) => name));
  return columns.map(({ type }, at) => ({ name: names[at] as string, type }));
}

/** The texts of the items of the JSON list `text`, which a parser has read before. */
function itemsOf(text: string): readonly string[] {
  const items: string[] = [];
  let depth = 0;
  let from = 1;
  for (let at = 0; at < text.length; at += 1) {
    const each = text[at];
    if (each === '"') {
      for (at += 1; text[at] !== '"'; at += 1) if (text[at] === "\\") at += 1;
    } else if (each === "[" || each === "{") depth += 1;
    else if (each === "]" || each === "}") {
      depth -= 1;
      if (depth === 0 && at > from) items.push(text.slice(from, at));
    } else if (each === "," && depth === 1) {
      items.push(text.slice(from, at));
      from = at + 1;
    }
  }
  return items.map((item) => item.trim());
}

/** `value`, which a parser read from `written`, with each object in it that has a key twice as the text it is. */
function withTexts(value: unknown, written: string): unknown {
  if (typeof value !== "object" || value === null || !repeatsAKey(written)) return value;
  if (!Array.isArray(value)) return written;
  const items = itemsOf(written);
  return value.map((item: unknown, at) => withTexts(item, items[at] as string));
}

/** The values of a text, each whole number that a parser would change as its digits. */
export const withDigits = (text: string): unknown => numbersAsTexts(parseExact(text));

/**
 * How the text of some rows is read. A map may hold a key twice, of which a parser keeps the last without a word: such
 * a map stays its text, and `kept` is told the place of its cell. A number a parser would change is its digits.
 */
export function rowParser(kept: (place: number) => void): (text: string) => unknown {
  return (text) => {
    const rows = parsed(text, withDigits);
    if (!text.includes("{") || !repeatsAKey(text) || !Array.isArray(rows)) return rows;
    const written = itemsOf(text);
    return rows.map((row: unknown, at) => {
      if (!Array.isArray(row)) return row;
      const cells = itemsOf(written[at] as string);
      return row.map((cell: unknown, place) => {
        const shown = withTexts(cell, cells[place] as string);
        if (shown !== cell) kept(place);
        return shown;
      });
    });
  };
}
