/**
 * The requests Studio writes for an object of the tree, and the package's function table. Both read fifty documents;
 * Generate Query names the fields too, so they are there to take out.
 */
import type { DialectRequestColumn } from "@libredb/provider-sdk/calls";
import { solrConfirmation } from "./confirmation";
import { shownSentence } from "./shown";

const MAX_FIELDS = 20;
/** A name a list of fields reads as one field, where a dot, a space or a sign would make it something else. */
const PLAIN_FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A name of the server's own, such as `_version_`: Solr keeps those with an underscore at both ends for itself. */
const RESERVED_FIELD = /^_.*_$/;

/** The object's name in JSON's quotes, with each character that would be drawn as nothing written as its escape. */
const collectionOf = (path: readonly string[]): string => shownSentence(JSON.stringify(path[0]));

export function solrTable(path: readonly string[]): string {
  return `{"query": {"collection": ${collectionOf(path)}, "query": "*:*", "limit": 50}}`;
}

export function solrSelect(path: readonly string[], columns: readonly DialectRequestColumn[] = []): string {
  const fields = columns.map(({ name }) => name).filter((name) => PLAIN_FIELD.test(name) && !RESERVED_FIELD.test(name));
  if (fields.length === 0) return solrTable(path);
  const named = fields.slice(0, MAX_FIELDS).map((name) => JSON.stringify(name));
  return `{
  "query": {
    "collection": ${collectionOf(path)},
    "query": "*:*",
    "fields": [${named.join(", ")}],
    "limit": 50
  }
}`;
}

/** The package's function table, by engine id and by the name the manifest states. */
export const SOLR_FUNCTIONS = Object.freeze({
  solr: Object.freeze({ solrTable, solrSelect, solrConfirmation }),
});
