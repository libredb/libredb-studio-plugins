/**
 * A collection's source: what the server itself says of it, as JSON. No text of it makes the collection again, and
 * nothing in it is a record.
 */
import type { ObjectSourceDocument, ObjectSourcePart } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { readCollection, SAMPLED_RECORDS } from "./objects";

const SAMPLED = `The columns of metadata come from at most the first ${SAMPLED_RECORDS} records, so a key few records have may be missing.`;
/** The most characters of one part, with its indentation or without. */
const MAX_SHOWN = 1_048_576;
const TOO_LONG = "This is longer than 1 MiB of JSON, the most that is shown.";
const STATED = ["id", "name", "tenant", "database", "dimension", "metadata", "version", "log_position"];

/** Whether `json`, which has no space between its values, stays within the bound once it is indented by two. */
function indentedFits(json: string): boolean {
  let length = json.length;
  let depth = 0;
  // A text in quotes, two brackets with nothing between them, or one character that ends or starts a line.
  for (const [each] of json.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|\[\]|\{\}|[[\]{},:]/g)) {
    if (each === "[" || each === "{") depth += 1;
    else if (each === "]" || each === "}") depth -= 1;
    else if (each === ":") length += 1;
    if (each.length === 1 && each !== ":") length += 1 + 2 * depth;
    if (length > MAX_SHOWN) return false;
  }
  return length <= MAX_SHOWN;
}

function rendered(id: string, label: string, value: unknown): ObjectSourcePart {
  const json = JSON.stringify(value);
  if (json.length > MAX_SHOWN) return { id, label, unavailable: TOO_LONG };
  const text = indentedFits(json) ? JSON.stringify(value, null, 2) : json;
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
