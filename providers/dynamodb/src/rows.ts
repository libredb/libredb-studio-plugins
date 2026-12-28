/**
 * Items as the rows of a result, and what an answer that holds items goes on from.
 */
import type { JsonCellText } from "@libredb/provider-sdk/calls";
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
      const { value, text } = cellOf(item[name], name);
      if (text !== undefined) texts.push({ row: firstRow + at, column, text });
      return value;
    }),
  );
}
