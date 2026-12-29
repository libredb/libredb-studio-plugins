/**
 * The source of an object: the server's own JSON of its schema and of what else it says of it. No text of it creates
 * the object again.
 */
import {
  applySourceBound,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { isObject } from "./answer";
import type { Send } from "./client";
import { isPermissionRefusal, SolrError } from "./errors";
import { type Kind, nameOf } from "./objects";

interface PartRead {
  readonly id: string;
  readonly label: string;
  /** What the part shows, or undefined where the server does not know the object. */
  read(send: Send, name: string): Promise<unknown>;
}

/** An own member of `value`, or undefined where it has none or is no object. */
const member = (value: unknown, name: string): unknown =>
  isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;

const SCHEMA: PartRead = {
  id: "schema",
  label: "Schema",
  read: async (send, name) => (await send({ route: "schema", name })).body.schema,
};
const STATE: PartRead = {
  id: "state",
  label: "State",
  read: async (send, name) =>
    member(member((await send({ route: "collectionState", name })).body.cluster, "collections"), name),
};
const STATUS: PartRead = {
  id: "status",
  label: "Status",
  async read(send, name) {
    const status = member((await send({ route: "coreStatus", name })).body.status, name);
    // A core the server does not have is answered as an empty object.
    return isObject(status) && Object.keys(status).length > 0 ? status : undefined;
  },
};
const DEFINITION: PartRead = {
  id: "definition",
  label: "Definition",
  async read(send, name) {
    const { aliases, properties } = (await send({ route: "aliases" })).body;
    const collections = member(aliases, name);
    if (typeof collections !== "string") return undefined;
    return { name, collections: collections.split(","), properties: member(properties, name) ?? {} };
  },
};

const PARTS: Readonly<Record<Kind, readonly [PartRead, PartRead]>> = {
  collection: [SCHEMA, STATE],
  core: [SCHEMA, STATUS],
  alias: [DEFINITION, SCHEMA],
};

/** Whether `json`, which has no space between its values, stays within the bound once it is indented by two. */
function indentedFits(json: string): boolean {
  let length = json.length;
  if (length > SOURCE_CHARACTER_LIMIT) return false;
  let depth = 0;
  // A text in quotes, two brackets with nothing between them, or one character that ends or starts a line.
  for (const [each] of json.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|\[\]|\{\}|[[\]{},:]/g)) {
    if (each === "[" || each === "{") depth += 1;
    else if (each === "]" || each === "}") depth -= 1;
    else if (each === ":") length += 1;
    if (each.length === 1 && each !== ":") length += 1 + 2 * depth;
    if (length > SOURCE_CHARACTER_LIMIT) return false;
  }
  return true;
}

function rendered(id: string, label: string, value: unknown): ObjectSourcePart {
  const json = JSON.stringify(value);
  const { text, truncated } = applySourceBound(
    indentedFits(json) ? JSON.stringify(value, null, 2) : json,
    SOURCE_CHARACTER_LIMIT,
  );
  const part = { id, label, text, language: "json", form: "partial", origin: "rendered" } as const;
  return truncated === undefined ? part : { ...part, truncated };
}

export async function readSource(send: Send, path: readonly string[], kind: Kind): Promise<ObjectSourceDocument> {
  const name = nameOf(path);
  const partOf = async ({ id, label, read }: PartRead): Promise<ObjectSourcePart> => {
    try {
      const value = await read(send, name);
      if (value === undefined) throw new SolrError("query", `This server has no ${kind} named ${name}.`);
      return rendered(id, label, value);
    } catch (error) {
      if (!isPermissionRefusal(error)) throw error;
      return { id, label, unavailable: error.message };
    }
  };
  const [first, second] = PARTS[kind];
  return { path, kind, parts: await Promise.all([partOf(first), partOf(second)]) };
}
