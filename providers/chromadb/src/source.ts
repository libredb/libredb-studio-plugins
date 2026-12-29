/**
 * A collection's source: what the server itself says of it, as JSON. No text of it makes the collection again, and
 * nothing in it is a record.
 */
import { indentedJson, type ObjectSourceDocument, type ObjectSourcePart } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { readCollection, SAMPLED_RECORDS } from "./objects";

const SAMPLED = `The columns of metadata come from at most the first ${SAMPLED_RECORDS} records, so a key few records have may be missing.`;
/** The most characters of one part, with its indentation or without. */
const MAX_SHOWN = 1_048_576;
const TOO_LONG = "This is longer than 1 MiB of JSON, the most that is shown.";
const STATED = ["id", "name", "tenant", "database", "dimension", "metadata", "version", "log_position"];

function rendered(id: string, label: string, value: unknown): ObjectSourcePart {
  const text = indentedJson(value, MAX_SHOWN);
  if (text.length > MAX_SHOWN) return { id, label, unavailable: TOO_LONG };
  return { id, label, text, language: "json", form: "partial", origin: "rendered" };
}

export async function readSource(send: Send, path: readonly string[], kind: string): Promise<ObjectSourceDocument> {
  const collection = await readCollection(send, path);
  const stated = STATED.filter((name) => Object.hasOwn(collection, name)).map((name) => [name, collection[name]]);
  const part = (id: string, label: string, name: string): readonly ObjectSourcePart[] =>
    Object.hasOwn(collection, name) ? [rendered(id, label, collection[name])] : [];
  return {
    path,
    kind,
    parts: [
      rendered("collection", "Collection", Object.fromEntries(stated)),
      ...part("configuration", "Configuration", "configuration_json"),
      ...part("schema", "Schema", "schema"),
      { id: "sampled", label: "Sampled metadata", unavailable: SAMPLED, statement: true },
    ],
  };
}
