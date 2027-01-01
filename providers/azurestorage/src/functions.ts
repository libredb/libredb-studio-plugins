/**
 * The requests Studio writes for an object of the tree, and the package's function table. A click on a table reads its
 * entities, and on a queue its next messages; Generate Query names the partition, since a filter without it reads the
 * whole table.
 */
import { splitKey } from "./names";
import { azurePaste } from "./paste";
import { PEEK_MAX } from "./request";
import { shownSentence } from "./shown";

/** `value` as one line of JSON, with each character that would be drawn as nothing written as its escape. */
const quoted = (value: string): string => shownSentence(JSON.stringify(value));

export function azureTable([table = ""]: readonly string[]): string {
  return `{"entities": {"table": ${quoted(table)}}}`;
}

export function azureSelect([table = ""]: readonly string[]): string {
  return `{"entities": {"table": ${quoted(table)}, "filter": "PartitionKey eq 'value'", "limit": 500}}`;
}

export function azureRowAction([name = ""]: readonly string[], actionId: string): string | null {
  switch (actionId) {
    case "peek":
      return `{"messages": {"queue": ${quoted(name)}, "limit": ${PEEK_MAX}}}`;
    case "list":
      return `{"blobs": {"container": ${quoted(name)}, "limit": 1000}}`;
    case "versions": {
      const address = splitKey(name);
      if (address === undefined) return null;
      const { container, blob } = address;
      return `{"blobs": {"container": ${quoted(container)}, "prefix": ${quoted(blob)}, "include": ["snapshots", "versions", "deleted"]}}`;
    }
    default:
      return null;
  }
}

/** The package's function table, by engine id and by the name the manifest states. */
export const AZURE_FUNCTIONS = Object.freeze({
  azurestorage: Object.freeze({ azureTable, azureSelect, azureRowAction, azurePaste }),
});
