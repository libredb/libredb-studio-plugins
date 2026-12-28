/**
 * The tree: the collections and aliases of a SolrCloud, or the cores of a standalone server, flat, each with the fields
 * of its schema and those its index holds under a dynamic rule of the schema.
 */
import type { ColumnSchema, KindCount, ObjectDetail, ObjectDetailBatch } from "@libredb/provider-sdk/calls";
import { isObject, type JsonObject } from "./answer";
import { MAX_IN_FLIGHT, type Send } from "./client";
import { hasStatus, isPermissionRefusal, notSolr, refusedBeforeSend, SolrError } from "./errors";
import { isCollectionName, type RouteName } from "./routes";
import { uniqueKeyOf } from "./rows";

/** How the server runs, or `unknown` where this user may read neither its state nor a listing. */
export type Mode = "solrcloud" | "std" | "unknown";
export type Kind = "collection" | "alias" | "core";

const KINDS: readonly Kind[] = ["collection", "alias", "core"];
const MAX_NAMES = 10_000;
const MAX_DESCRIBED = 200;

/** Where the names of each kind are listed, and in which mode a server has them. */
const LISTINGS: Readonly<Record<Kind, { readonly mode: Mode; readonly route: RouteName; readonly plural: string }>> = {
  collection: { mode: "solrcloud", route: "collections", plural: "collections" },
  alias: { mode: "solrcloud", route: "aliases", plural: "aliases" },
  core: { mode: "std", route: "cores", plural: "cores" },
};

/** The order of two texts by code point, which the default sort's code units are not. */
function byCodePoint(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function namesIn(kind: Kind, { collections, aliases, status }: JsonObject): readonly string[] {
  const listed = { collection: collections, alias: aliases, core: status }[kind];
  if (kind !== "collection" && isObject(listed)) return Object.keys(listed);
  if (kind === "collection" && Array.isArray(listed) && listed.every((name) => typeof name === "string")) {
    return listed as string[];
  }
  throw notSolr();
}

/** The names of one kind in code point order, read from an answer that lists them. */
export function listedNames(kind: Kind, body: JsonObject): readonly string[] {
  const names = namesIn(kind, body);
  if (names.length > MAX_NAMES) {
    const most = MAX_NAMES.toLocaleString("en-US");
    throw new SolrError(
      "query",
      `This server has more than ${most} ${LISTINGS[kind].plural}, more than the tree lists.`,
    );
  }
  return [...names].sort(byCodePoint);
}

/** Every name of one kind. A SolrCloud's cores are the replicas of its collections, and are no objects of their own. */
export async function listNames(send: Send, mode: Mode, kind: Kind): Promise<readonly string[]> {
  if (mode === "unknown") throw new SolrError("permission", "This user may not list collections or cores.");
  const listing = LISTINGS[kind];
  return listing.mode === mode ? listedNames(kind, (await send({ route: listing.route })).body) : [];
}

export async function countKinds(send: Send, mode: Mode): Promise<Readonly<Record<string, KindCount>>> {
  const counts = KINDS.map(async (kind): Promise<readonly [Kind, KindCount]> => {
    try {
      return [kind, { count: (await listNames(send, mode, kind)).length }];
    } catch (error) {
      if (!isPermissionRefusal(error)) throw error;
      return [kind, { unavailable: error.message }];
    }
  });
  return Object.fromEntries(await Promise.all(counts));
}

/** The name a path of the tree holds. */
export function nameOf(path: readonly string[]): string {
  const [name, ...rest] = path;
  if (name === undefined || rest.length > 0) {
    throw refusedBeforeSend("An object of Solr is named by its name alone. Nothing was sent.");
  }
  return name;
}

/**
 * `work` over `items`, as many at once as the connection has sockets, so a request waits for those of a few items and
 * never for those of all. The first failure is the answer, and no item is begun after it.
 */
async function each<Item, Result>(
  items: readonly Item[],
  work: (item: Item) => Promise<Result>,
): Promise<readonly Result[]> {
  const results: Result[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const at = next;
      next += 1;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one item after another is what bounds the requests at once.
        results[at] = await work(items[at] as Item);
      } catch (error) {
        next = items.length;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: MAX_IN_FLIGHT }, worker));
  return results;
}

/**
 * What `work` makes of each named object. One that is gone since it was listed is left out, and so is one this user may
 * not read, since a user for some collections may still list them all; where every one is refused, the refusal is
 * thrown. A name no request can hold is left out too.
 */
export async function eachReadable<Result>(
  names: readonly string[],
  work: (name: string) => Promise<Result>,
): Promise<readonly Result[]> {
  let refusal: SolrError | undefined;
  const results = await each(names.filter(isCollectionName), async (name) => {
    try {
      return [await work(name)];
    } catch (error) {
      if (hasStatus(error, 404)) return [];
      // A server may ask for a sign-in for this one alone.
      if (!isPermissionRefusal(error) && !hasStatus(error, 401)) throw error;
      refusal ??= error;
      return [];
    }
  });
  const read = results.flat(1) as Result[];
  if (refusal !== undefined && read.length === 0) throw refusal;
  return read;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
/** A default as its text, or as its JSON where it is none. */
const defaultOf = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));

/** A field of the schema, as `showDefaults` states it with what its type gives it. */
function schemaColumn(field: JsonObject, key: string | undefined): ColumnSchema {
  const { type, multiValued, required, stored, docValues, useDocValuesAsStored } = field;
  const isPrimary = field.name === key;
  const shown = stored === true || (docValues === true && useDocValuesAsStored === true);
  return {
    name: text(field.name),
    type: `${text(type)}${multiValued === true ? "[]" : ""}`,
    nullable: required !== true && !isPrimary,
    isPrimary,
    ...(field.default === undefined ? {} : { defaultValue: defaultOf(field.default) }),
    ...(shown ? {} : { projectable: false }),
  };
}

/** A field of the index, whose flags are one text: `S` for stored, `D` for doc values, `M` for many values. */
function indexColumn(name: string, field: unknown): ColumnSchema {
  const { type, schema } = isObject(field) ? field : {};
  const flags = text(schema);
  return {
    name,
    type: `${text(type)}${flags.includes("M") ? "[]" : ""}`,
    nullable: true,
    isPrimary: false,
    ...(/[SD]/.test(flags) ? {} : { projectable: false }),
  };
}

/** The fields the index holds, none where this user may not read it. */
async function indexFieldsOf(send: Send, name: string): Promise<JsonObject> {
  try {
    const { fields } = (await send({ route: "indexFields", name })).body;
    return isObject(fields) ? fields : {};
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return {};
  }
}

/** The fields the schema names, the unique key first. */
async function schemaColumns(send: Send, name: string): Promise<readonly ColumnSchema[]> {
  const [key, { body }] = await Promise.all([uniqueKeyOf(send, name), send({ route: "fields", name })]);
  if (!Array.isArray(body.fields)) throw notSolr();
  const columns = body.fields
    .filter((field): field is JsonObject => isObject(field) && typeof field.name === "string")
    .map((field) => schemaColumn(field, key));
  return [...columns.filter(({ isPrimary }) => isPrimary), ...columns.filter(({ isPrimary }) => !isPrimary)];
}

async function describe(send: Send, name: string): Promise<ObjectDetail> {
  const [columns, inIndex] = await Promise.all([schemaColumns(send, name), indexFieldsOf(send, name)]);
  const declared = new Set(columns.map((column) => column.name));
  const others = Object.keys(inIndex)
    .filter((field) => !declared.has(field))
    .sort(byCodePoint)
    .map((field) => indexColumn(field, inIndex[field]));
  return { path: [name], columns: [...columns, ...others], indexes: [], foreignKeys: [] };
}

export async function describeOne(send: Send, path: readonly string[]): Promise<ObjectDetail> {
  return describe(send, nameOf(path));
}

export async function describeAll(
  send: Send,
  mode: Mode,
  kind: Kind,
  limit = MAX_DESCRIBED,
): Promise<ObjectDetailBatch> {
  const names = await listNames(send, mode, kind);
  const described = names.slice(0, limit);
  return {
    details: await eachReadable(described, (name) => describe(send, name)),
    ...(names.length > limit
      ? { truncated: { limit, reason: `The first ${limit.toLocaleString("en-US")} by name are described.` } }
      : {}),
  };
}
