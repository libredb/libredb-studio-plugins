/** Documents of an answer, and the rows of a result they become. */
import type { JsonCellText } from "@libredb/provider-sdk/calls";
import { isObject, type JsonObject, memberOf } from "./answer";
import { notMeilisearch } from "./errors";
import { cellOf } from "./values";

/** The documents `body` lists under `member`, which are at most `most`. */
export function documentsIn(body: unknown, member: "results" | "hits", most: number): readonly JsonObject[] {
  const documents = memberOf(body, member);
  if (!Array.isArray(documents) || documents.length > most || !documents.every(isObject)) throw notMeilisearch();
  return documents;
}

/**
 * `documents` as rows under the columns `names`, the first of them row `firstRow` of the result; `texts` takes the
 * texts of the cells whose numbers are shown as texts.
 */
export function rowsOf(
  documents: readonly JsonObject[],
  { names, firstRow, texts }: { names: readonly string[]; firstRow: number; texts: JsonCellText[] },
): readonly (readonly unknown[])[] {
  return documents.map((document, at) =>
    names.map((name, column) => {
      if (!Object.hasOwn(document, name)) return undefined;
      const { value, text } = cellOf(document[name]);
      if (text !== undefined) texts.push({ row: firstRow + at, column, text });
      return value;
    }),
  );
}
