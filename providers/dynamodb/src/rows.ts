/**
 * Items as the rows of a result, and what an answer that holds items goes on from.
 *
 * Items that wait do so as their text: as values they take up to 20 times as much, and an answer's 1 MB may be 100,000
 * small ones. So a read makes the values of about 1 MiB of text, and of the items after those once it is asked again.
 */
import { BATCH_MAX_BYTES, type JsonCellText } from "@libredb/provider-sdk/calls";
import type { JsonObject } from "./client";
import { notDynamodb } from "./refusals";
import { cellOf } from "./values";

/** What the package adds to every read and write of the editor, so the answer says what it was billed as. */
export const ASKS_CAPACITY = Object.freeze({ ReturnConsumedCapacity: "TOTAL" });

/** The items of an answer; an answer without any holds none. */
export function itemsOf({ Items: items = [] }: JsonObject, writes = false): readonly JsonObject[] {
  const isItem = (item: unknown) => typeof item === "object" && item !== null && !Array.isArray(item);
  if (!Array.isArray(items) || !items.every(isItem)) throw notDynamodb(writes);
  return items as readonly JsonObject[];
}

/** A number past a double's range was read as an infinite one, which JSON writes as null: it stays a number, as any it is refused. */
const inRange = (_name: string, value: unknown): unknown => (value === Infinity || value === -Infinity ? 0 : value);

/** The texts `items` wait as. */
export const textsOf = (items: readonly JsonObject[]): readonly string[] =>
  items.map((item) => {
    const text = JSON.stringify(item);
    return text.includes("null") ? JSON.stringify(item, inRange) : text;
  });

/** The most items one read turns into rows. */
const MAX_CONVERTED = 1_000;

/** How many of the items `held` waiting from `start` on, and before `end`, one read turns into rows. */
export function convertible(held: readonly string[], start: number, end: number): number {
  const most = Math.min(end, held.length, start + MAX_CONVERTED);
  let count = 0;
  for (let size = 0; start + count < most; count += 1) {
    size += held[start + count]!.length;
    if (count > 0 && size > BATCH_MAX_BYTES) break;
  }
  return count;
}

/** `count` of the items `held` waiting, from `start` on. */
export const itemsFrom = (held: readonly string[], start: number, count: number): readonly JsonObject[] =>
  held.slice(start, start + count).map((text) => JSON.parse(text) as JsonObject);

/** The items `held` waiting from `start` on, and before `end`, one after the other. */
export function* itemsOneByOne(held: readonly string[], start: number, end: number): Iterable<JsonObject> {
  for (let at = start; at < Math.min(end, held.length); at += 1) yield JSON.parse(held[at]!) as JsonObject;
}

/** The key an answer's table goes on from, or undefined after its end. */
export function lastKeyOf({ LastEvaluatedKey: key }: JsonObject): unknown {
  return typeof key === "object" && key !== null && Object.keys(key).length > 0 ? key : undefined;
}

/** `items` as rows under the columns `names`, the first of them row `firstRow` of the result; `texts` takes their texts. */
export function rowsOf(
  items: readonly JsonObject[],
  names: readonly string[],
  firstRow: number,
  texts: JsonCellText[],
): readonly (readonly unknown[])[] {
  return items.map((item, at) =>
    names.map((name, column) => {
      if (!Object.hasOwn(item, name)) return undefined;
      const { value, text } = cellOf(item[name]);
      if (text !== undefined) texts.push({ row: firstRow + at, column, text });
      return value;
    }),
  );
}
