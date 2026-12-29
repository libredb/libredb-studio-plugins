/**
 * The requests Studio writes for an object of the tree, and the package's function table. Both read fifty documents;
 * Generate Query names the fields too, so they are there to take out.
 */
import type { DialectRequestColumn } from "@libredb/provider-sdk/calls";
import { meilisearchConfirmation } from "./confirmation";
import { shownSentence } from "./shown";

const MAX_FIELDS = 20;
/** A name a list of fields reads as one field: a dot would lead into an object. */
const PLAIN_FIELD = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** The object's name in JSON's quotes, with each character that would be drawn as nothing written as its escape. */
const indexOf = (path: readonly string[]): string => shownSentence(JSON.stringify(path[0]));

export function meilisearchTable(path: readonly string[]): string {
  return `{"documents": {"index": ${indexOf(path)}, "limit": 50}}`;
}

export function meilisearchSelect(path: readonly string[], columns: readonly DialectRequestColumn[] = []): string {
  const fields = columns.map(({ name }) => name).filter((name) => PLAIN_FIELD.test(name));
  if (fields.length === 0) return meilisearchTable(path);
  const named = fields.slice(0, MAX_FIELDS).map((name) => JSON.stringify(name));
  return `{
  "documents": {
    "index": ${indexOf(path)},
    "fields": [${named.join(", ")}],
    "limit": 50
  }
}`;
}

/** The package's function table, by engine id and by the name the manifest states. */
export const MEILISEARCH_FUNCTIONS = Object.freeze({
  meilisearch: Object.freeze({ meilisearchTable, meilisearchSelect, meilisearchConfirmation }),
});
