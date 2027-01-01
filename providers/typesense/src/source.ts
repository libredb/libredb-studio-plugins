/**
 * The source of an object: the server's own JSON of it, and for a collection that of its synonyms and curations where
 * the version keeps them there. No text of it creates the object again.
 *
 * Two things are never shown: of an API key anything but what it is for, since the list holds the first characters of
 * each, and of the model of a field anything but its name, since it signs in with a key of its own.
 */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { isObject, type JsonObject } from "./answer";
import type { Send } from "./client";
import { hasCause, isPermissionRefusal, notTypesense, TypesenseError } from "./errors";
import { collectionOf, type Kind, listed, nameOf } from "./objects";
import { shownName } from "./routes";

const OF_A_KEY = ["id", "description", "actions", "collections", "expires_at", "autodelete"];
const OF_A_MODEL = ["model_name", "indexing_prefix", "query_prefix"];

const only = (value: JsonObject, names: readonly string[]): JsonObject =>
  Object.fromEntries(Object.entries(value).filter(([name]) => names.includes(name)));

/** A field of a schema, of its model the members on the list and the names of the others. */
function fieldShown(field: unknown): unknown {
  if (!isObject(field) || field.embed === undefined) return field;
  const { embed } = field;
  const model = isObject(embed) ? embed.model_config : undefined;
  if (!isObject(embed) || !isObject(model)) return { ...field, embed: null };
  const others = Object.keys(model).filter((name) => !OF_A_MODEL.includes(name));
  const shown = { ...only(model, OF_A_MODEL), ...(others.length === 0 ? {} : { "not shown": others }) };
  return { ...field, embed: { ...embed, model_config: shown } };
}

interface PartRead {
  readonly id: string;
  readonly label: string;
  read(send: Send, name: string, kind: Kind): Promise<unknown>;
}

const SCHEMA: PartRead = {
  id: "schema",
  label: "Schema",
  async read(send, name, kind) {
    const collection = await collectionOf(send, kind, name);
    if (!isObject(collection) || !Array.isArray(collection.fields)) throw notTypesense();
    return { ...collection, fields: collection.fields.map(fieldShown) };
  },
};
/** What 29.1 keeps with a collection, and 30.2 in sets of their own. */
const ofCollection = (id: string, label: string, route: "synonyms" | "overrides"): PartRead => ({
  id,
  label,
  read: async (send, name) => (await send({ route, name })).body,
});
const DEFINITION: PartRead = {
  id: "definition",
  label: "Definition",
  async read(send, name, kind) {
    const entry = (await listed(send, kind)).find((each) => each.name === name);
    if (entry === undefined) {
      throw new TypesenseError("query", `The server has no longer what the tree shows as ${shownName(name)}.`);
    }
    return kind === "key" ? only(entry.said, OF_A_KEY) : entry.said;
  },
};

const PARTS: Readonly<Partial<Record<Kind, readonly PartRead[]>>> = {
  collection: [
    SCHEMA,
    ofCollection("synonyms", "Synonyms", "synonyms"),
    ofCollection("curation", "Curation", "overrides"),
  ],
  alias: [DEFINITION, SCHEMA],
};

function rendered(id: string, label: string, value: unknown): ObjectSourcePart {
  const { text, truncated } = applySourceBound(indentedJson(value), SOURCE_CHARACTER_LIMIT);
  const part = { id, label, text, language: "json", form: "partial", origin: "rendered" } as const;
  return truncated === undefined ? part : { ...part, truncated };
}

export async function readSource(send: Send, path: readonly string[], kind: Kind): Promise<ObjectSourceDocument> {
  const name = nameOf(path);
  const partOf = async ({ id, label, read }: PartRead): Promise<readonly ObjectSourcePart[]> => {
    try {
      return [rendered(id, label, await read(send, name, kind))];
    } catch (error) {
      if (hasCause(error, "no-route") && id !== SCHEMA.id) return [];
      if (!isPermissionRefusal(error) && !(kind === "alias" && hasCause(error, "no-object"))) throw error;
      return [{ id, label, unavailable: (error as TypesenseError).message }];
    }
  };
  const [first, ...others] = (await Promise.all((PARTS[kind] ?? [DEFINITION]).map(partOf))).flat();
  // The first part of every kind is one that is never left out.
  return { path, kind, parts: [first as ObjectSourcePart, ...others] };
}
