/** Documents of an answer as the rows of a result. */
import type { JsonCellText } from "@libredb/provider-sdk/calls";
import { isObject, isRawNumber, type JsonObject } from "./answer";
import type { Answer, Send } from "./client";
import { HIGHLIGHTING } from "./columns";
import { hasStatus, isPermissionRefusal, notSolr } from "./errors";
import { cellOf } from "./values";

/** The documents of one answer, and what was highlighted in them under their unique key. */
export interface Found {
  readonly docs: readonly JsonObject[];
  readonly highlighting: JsonObject | undefined;
}

/** The documents of an answer to a search for at most `limit` of them. */
export function foundIn({ body: { response, highlighting } }: Answer, limit: number): Found {
  const docs = isObject(response) ? response.docs : undefined;
  if (!Array.isArray(docs) || docs.length > limit || !docs.every(isObject)) throw notSolr();
  return { docs, highlighting: isObject(highlighting) ? highlighting : undefined };
}

/** The name of the collection's unique key, or undefined where the schema has none or this user may not read it. */
export async function uniqueKeyOf(send: Send, collection: string): Promise<string | undefined> {
  try {
    const { uniqueKey } = (await send({ route: "uniqueKey", name: collection })).body;
    if (typeof uniqueKey !== "string") throw notSolr();
    return uniqueKey;
  } catch (error) {
    // Both tested versions answer 500 for a schema without a key.
    if (isPermissionRefusal(error) || hasStatus(error, 500)) return undefined;
    throw error;
  }
}

/** Whether a document lacks the key its highlighting is found by. */
export function lacksKey({ docs, highlighting }: Found, key: string): boolean {
  return highlighting !== undefined && docs.some((doc) => !Object.hasOwn(doc, key));
}

/** What was highlighted in `doc`, or undefined for nothing. */
function highlightedIn(doc: JsonObject, highlighting: JsonObject | undefined, key: string): unknown {
  if (highlighting === undefined || !Object.hasOwn(doc, key)) return undefined;
  const id = doc[key];
  const text = isRawNumber(id) ? id.rawJSON : String(id);
  return Object.hasOwn(highlighting, text) ? highlighting[text] : undefined;
}

/**
 * `found` as rows under the columns `shown`, the first of them row `firstRow` of the result; `texts` takes the texts of
 * the cells whose numbers are shown as texts.
 */
export function rowsOf(
  { docs, highlighting }: Found,
  {
    shown,
    key,
    firstRow,
    texts,
  }: {
    readonly shown: readonly (string | typeof HIGHLIGHTING)[];
    readonly key: string;
    readonly firstRow: number;
    readonly texts: JsonCellText[];
  },
): readonly (readonly unknown[])[] {
  return docs.map((doc, at) =>
    shown.map((field, column) => {
      const member =
        field === HIGHLIGHTING
          ? highlightedIn(doc, highlighting, key)
          : Object.hasOwn(doc, field)
            ? doc[field]
            : undefined;
      if (member === undefined) return undefined;
      const { value, text } = cellOf(member);
      if (text !== undefined) texts.push({ row: firstRow + at, column, text });
      return value;
    }),
  );
}
