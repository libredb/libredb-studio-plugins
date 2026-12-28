/**
 * The requests Studio writes for a collection of the tree, and the package's function table. No request has a limit:
 * the grid's page bounds a read, and Load more goes on from there.
 */
import { chromadbConfirmation } from "./confirmation";
import { shownSentence } from "./shown";

/** `name` in JSON's quotes, with each character that would be drawn as nothing or move the text written as its escape. */
const quoted = (name: string): string => shownSentence(JSON.stringify(name));

export function chromadbTable([database = "", collection = ""]: readonly string[]): string {
  return `{"get": {"database": ${quoted(database)}, "collection": ${quoted(collection)}}}`;
}

/** Chroma answers all metadata of a record or none, so no column Studio hands over changes the request. */
export function chromadbSelect([database = "", collection = ""]: readonly string[]): string {
  return `{
  "get": {
    "database": ${quoted(database)},
    "collection": ${quoted(collection)},
    "include": ["documents", "metadatas", "embeddings"]
  }
}`;
}

/** The package's function table, by engine id and by the name the manifest states. */
export const CHROMADB_FUNCTIONS = Object.freeze({
  chromadb: Object.freeze({ chromadbTable, chromadbSelect, chromadbConfirmation }),
});
