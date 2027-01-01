/**
 * The tree: the collections and aliases, and what else the server keeps of searches by name, each kind flat. Every kind
 * is read from one list, which the table below names, and a key that may not read one still sees the others.
 */
import type {
  ColumnSchema,
  DatabaseObject,
  IndexSchema,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { figureOf, isObject, type JsonObject, memberOf } from "./answer";
import { MAX_IN_FLIGHT, type Send } from "./client";
import { hasCause, isPermissionRefusal, notTypesense, refusedBeforeSend, TypesenseError } from "./errors";
import { isAddressable, type RouteName } from "./routes";

const MAX_NAMES = 10_000;
const MAX_DESCRIBED = 200;

interface Listing {
  readonly route: RouteName;
  /** The member of the answer that holds the list, for an answer that is an object. */
  readonly member?: string;
  /** The member of an entry by which the tree names it. */
  readonly name: "name" | "id";
  readonly plural: string;
  /** What is said of a version that does not have the list. */
  readonly elsewhere?: string;
}

const ELSEWHERE = (what: string) => `This version keeps ${what} with each collection: open a collection's source.`;

const LISTINGS = Object.freeze({
  collection: { route: "collections", name: "name", plural: "collections" },
  alias: { route: "aliases", member: "aliases", name: "name", plural: "aliases" },
  synonym_set: { route: "synonymSets", name: "name", plural: "synonym sets", elsewhere: ELSEWHERE("synonyms") },
  curation_set: { route: "curationSets", name: "name", plural: "curation sets", elsewhere: ELSEWHERE("curations") },
  preset: { route: "presets", member: "presets", name: "name", plural: "presets" },
  stopwords: { route: "stopwords", member: "stopwords", name: "id", plural: "sets of stopwords" },
  // 29.1 answers an object with the member, and 30.2 the list by itself.
  analytics_rule: { route: "analyticsRules", member: "rules", name: "name", plural: "analytics rules" },
  key: { route: "keys", member: "keys", name: "id", plural: "API keys" },
} satisfies Record<string, Listing>);

export type Kind = keyof typeof LISTINGS;

const KINDS = Object.keys(LISTINGS) as Kind[];
const listingOf = (kind: Kind): Listing => LISTINGS[kind];

/** The order of two texts by code point, which the default sort's code units are not. */
function byCodePoint(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

/** One object of the tree: the name its path holds, and its entry in the list. */
export interface Entry {
  readonly name: string;
  readonly said: JsonObject;
}

function entriesIn(kind: Kind, body: unknown): readonly Entry[] {
  const { member, name, plural } = listingOf(kind);
  const list = Array.isArray(body) ? (body as readonly unknown[]) : memberOf(body, member ?? "");
  if (!Array.isArray(list)) throw notTypesense();
  if (list.length > MAX_NAMES) {
    throw new TypesenseError(
      "query",
      `This server has more than ${MAX_NAMES.toLocaleString("en-US")} ${plural}, more than the tree lists.`,
    );
  }
  return list
    .map((said: unknown): Entry => {
      const id = memberOf(said, name);
      if (!isObject(said) || (typeof id !== "string" && typeof id !== "number")) throw notTypesense();
      return { name: String(id), said };
    })
    .sort((left, right) => byCodePoint(left.name, right.name));
}

/** Every object of one kind by its name. `withFields` asks for the fields of collections too. */
export async function listed(send: Send, kind: Kind, withFields = false): Promise<readonly Entry[]> {
  const { route, elsewhere } = listingOf(kind);
  // A key for some collections has the others taken out of what is left behind the limit, so no fewer are asked for.
  const params = { limit: String(MAX_NAMES + 1), ...(withFields ? {} : { exclude_fields: "fields" }) };
  try {
    const { body } = await send({ route, ...(kind === "collection" ? { params } : {}) });
    return entriesIn(kind, body);
  } catch (error) {
    if (elsewhere === undefined || !hasCause(error, "no-route")) throw error;
    throw new TypesenseError("query", elsewhere, { is: "no-route" });
  }
}

/** The collections this key may read, each as the list has it without its fields. */
export const listCollections = async (send: Send): Promise<readonly JsonObject[]> =>
  (await listed(send, "collection")).map(({ said }) => said);

export async function countKinds(send: Send): Promise<Readonly<Record<string, KindCount>>> {
  const counts = KINDS.map(async (kind): Promise<readonly [Kind, KindCount]> => {
    try {
      return [kind, { count: (await listed(send, kind)).length }];
    } catch (error) {
      const isElsewhere = listingOf(kind).elsewhere !== undefined && hasCause(error, "no-route");
      if (!isPermissionRefusal(error) && !isElsewhere) throw error;
      return [kind, { unavailable: (error as TypesenseError).message }];
    }
  });
  return Object.fromEntries(await Promise.all(counts));
}

/** What the tree writes for an object: a key has a number and, where someone gave it one, a description. */
function shownAs(kind: Kind, { name, said }: Entry): string {
  return kind === "key" && typeof said.description === "string" && said.description !== "" ? said.description : name;
}

export async function listObjects(send: Send, kind: Kind): Promise<readonly DatabaseObject[]> {
  return (await listed(send, kind)).map((entry) => {
    const documents = kind === "collection" ? figureOf(entry.said.num_documents) : undefined;
    return {
      path: [entry.name],
      name: shownAs(kind, entry),
      kind,
      ...(documents === undefined ? {} : { rowCount: documents }),
    };
  });
}

/** The name a path of the tree holds. */
export function nameOf(path: readonly string[]): string {
  const [name, ...rest] = path;
  if (name === undefined || rest.length > 0) {
    throw refusedBeforeSend("An object of Typesense is named by its name alone. Nothing was sent.");
  }
  return name;
}

const ID: ColumnSchema = { name: "id", type: "string", nullable: false, isPrimary: true };

/** The type of a field, with what a search through it or over it has to know. */
function typeOf({ type, num_dim: dimensions, embed }: JsonObject): string {
  const named = typeof type === "string" ? type : "unknown";
  const count = figureOf(dimensions) ?? 0;
  const sized = count > 0 && named.endsWith("[]") ? `${named.slice(0, -1)}${count}]` : named;
  const model = memberOf(memberOf(embed, "model_config"), "model_name");
  return typeof model === "string" ? `${sized}, embedded by ${model}` : sized;
}

/** What a field is there for beside being read, each as an index of the fields that are. */
const MARKS: readonly (readonly [index: string, member: string])[] = [
  ["search", "index"],
  ["facet", "facet"],
  ["sort", "sort"],
  ["infix", "infix"],
];

function described(path: readonly string[], collection: unknown): ObjectDetail {
  const fields = memberOf(collection, "fields");
  if (!Array.isArray(fields) || !fields.every(isObject)) throw notTypesense();
  // A name with a star is a rule for fields to come, and the fields it made are listed beside it.
  const named = fields.filter(({ name }) => typeof name === "string" && !name.includes("*") && name !== "id");
  const columns = named.map((field): ColumnSchema => ({
    name: field.name as string,
    type: typeOf(field),
    nullable: field.optional === true,
    isPrimary: false,
    ...(field.store === false ? { projectable: false } : {}),
  }));
  const indexes = MARKS.map(([index, member]): IndexSchema => ({
    name: index,
    columns: named.filter((field) => field[member] === true).map(({ name }) => name as string),
    unique: false,
  })).filter((index) => index.columns.length > 0);
  return { path, columns: [ID, ...columns], indexes, foreignKeys: [] };
}

const NO_COLLECTION = "The collection this alias names does not exist.";

/** The collection an object names, which an alias does by another name. */
export async function collectionOf(send: Send, kind: Kind, name: string): Promise<unknown> {
  try {
    return (await send({ route: "collection", name })).body;
  } catch (error) {
    throw kind === "alias" && hasCause(error, "no-object")
      ? new TypesenseError("query", NO_COLLECTION, { is: "no-object" })
      : error;
  }
}

export async function describeOne(send: Send, path: readonly string[], kind: Kind): Promise<ObjectDetail> {
  return described(path, await collectionOf(send, kind, nameOf(path)));
}

/**
 * Describes each of `names`, as many at once as the connection has sockets. One that is gone since it was listed is left
 * out, and so is an alias of no collection; where the key may read none, the refusal is thrown.
 */
async function describeEach(send: Send, kind: Kind, names: readonly string[]): Promise<readonly ObjectDetail[]> {
  const read: (ObjectDetail | undefined)[] = [];
  let next = 0;
  let refusal: TypesenseError | undefined;
  const worker = async (): Promise<void> => {
    while (next < names.length) {
      const at = next;
      next += 1;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one after another is what bounds the requests at once.
        read[at] = await describeOne(send, [names[at] as string], kind);
      } catch (error) {
        if (isPermissionRefusal(error)) refusal ??= error;
        else if (!hasCause(error, "no-object")) {
          next = names.length;
          throw error;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: MAX_IN_FLIGHT }, worker));
  const details = read.filter((detail) => detail !== undefined);
  if (details.length === 0 && refusal !== undefined) throw refusal;
  return details;
}

export async function describeAll(send: Send, kind: Kind, limit = MAX_DESCRIBED): Promise<ObjectDetailBatch> {
  const entries = await listed(send, kind);
  const names = entries.slice(0, limit).map(({ name }) => name);
  const details =
    kind === "collection" && entries.length <= limit
      ? (await listed(send, kind, true)).slice(0, limit).map(({ name, said }) => described([name], said))
      : await describeEach(send, kind, names.filter(isAddressable));
  const reason = `The first ${limit.toLocaleString("en-US")} ${listingOf(kind).plural} by name are described.`;
  return { details, ...(entries.length > limit ? { truncated: { limit, reason } } : {}) };
}
