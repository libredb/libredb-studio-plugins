/** Documents, and the rows of a view, as the rows of a result: each member is a cell, and one that is not there none. */
import type { JsonCellText } from "@libredb/provider-sdk/calls";
import { isObject, type JsonObject, memberOf } from "./answer";
import { notCouchdb } from "./errors";
import { cellOf } from "./values";

/** The list `name` of an answer's body, which holds objects alone, and at most `most` of them. */
export function objectsOf(body: unknown, name: string, most = Number.POSITIVE_INFINITY): readonly JsonObject[] {
  const list = memberOf(body, name);
  if (!Array.isArray(list) || list.length > most || !list.every(isObject)) throw notCouchdb();
  return list as readonly JsonObject[];
}

/** `rows` under the columns `names`, the first of them row `firstRow` of the result; `texts` takes their cells' texts. */
export function cellsOf(
  rows: readonly JsonObject[],
  names: readonly string[],
  firstRow: number,
  texts: JsonCellText[],
): readonly (readonly unknown[])[] {
  return rows.map((row, at) =>
    names.map((name, column) => {
      if (!Object.hasOwn(row, name)) return undefined;
      const { value, text } = cellOf(row[name]);
      if (text !== undefined) texts.push({ row: firstRow + at, column, text });
      return value;
    }),
  );
}
