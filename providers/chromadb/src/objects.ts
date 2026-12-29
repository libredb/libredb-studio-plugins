/**
 * The tree: the databases of the tenant, each with its collections. A collection declares no metadata keys, so those
 * among its columns come from a small sample of its records.
 */
import type {
  ColumnSchema,
  Container,
  DatabaseObject,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  TreeContainersAnswer,
} from "@libredb/provider-sdk/calls";
import { isObject, isRawNumber, type JsonObject, memberOf } from "./answer";
import type { Send } from "./client";
import { inOrder, MAX_COLUMNS } from "./columns";
import { ChromadbError, hasStatus, isPermissionRefusal, isTooLarge, notChroma, refusedBeforeSend } from "./errors";
import { collectionIdOf, MAX_COLLECTIONS, MAX_DATABASES, refusesName } from "./routes";
import { recordsOfGet, type Row } from "./rows";
import type { Place } from "./writes";

export const SAMPLED_RECORDS = 50;
const MAX_DESCRIBED = 100;
/** The requests of one call that are out together, which is as many as the client sends at once. */
const AT_ONCE = 4;
const COUNT = (count: number): string => count.toLocaleString("en-US");
const TOO_MANY_DATABASES = `This tenant has more than ${COUNT(MAX_DATABASES)} databases, more than the tree lists. Fill in Database.`;
const TOO_MANY_COLLECTIONS = `This database has more than ${COUNT(MAX_COLLECTIONS)} collections, more than the tree lists. Its collections can be read by name in the editor.`;
const NO_LIST = "fill in Database, since this sign-in may not list the databases";

/** The entries of a listing whose name a path can hold, by name. */
function named(body: unknown, most: number, tooMany: string): readonly (JsonObject & { readonly name: string })[] {
  if (!Array.isArray(body)) throw notChroma();
  if (body.length > most) throw new ChromadbError("byte-budget-refusal", tooMany);
  const entries = new Map<string, JsonObject & { readonly name: string }>();
  for (const entry of body as readonly unknown[]) {
    const name = memberOf(entry, "name");
    if (typeof name !== "string" || refusesName("name", name) !== undefined) continue;
    entries.set(name, { ...(entry as JsonObject), name });
  }
  return inOrder(entries.keys()).map((name) => entries.get(name) as JsonObject & { readonly name: string });
}

/** The databases of the tenant, by name. */
export async function listDatabases(send: Send): Promise<readonly string[]> {
  const { body } = await send({ route: "databases" });
  return named(body, MAX_DATABASES, TOO_MANY_DATABASES).map(({ name }) => name);
}

/** The collections of a database, by name. */
export async function listCollections(
  send: Send,
  database: string,
): Promise<readonly (JsonObject & { readonly name: string })[]> {
  const { body } = await send({ route: "collections", database });
  return named(body, MAX_COLLECTIONS, TOO_MANY_COLLECTIONS);
}

/** A whole number the server counts, or an answer that is not Chroma's. */
export async function countOf(send: Send, request: Parameters<Send>[0]): Promise<number> {
  const { body } = await send(request);
  if (typeof body !== "number") throw notChroma();
  return body;
}

/** `work` for each of `items`, a few at a time, in their order. */
async function eachOf<Item, Done>(
  items: readonly Item[],
  work: (item: Item) => Promise<Done>,
): Promise<readonly Done[]> {
  const done: Done[] = [];
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const at = next;
      next += 1;
      try {
        // oxlint-disable-next-line no-await-in-loop -- a lane takes the next item once its last one is done.
        done[at] = await work(items[at] as Item);
      } catch (error) {
        // The call has failed, so no lane takes another one.
        next = items.length;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, lane));
  return done;
}

/**
 * `work` for each of `items`, without those that are gone and those this sign-in may not read. Where it may read none,
 * its refusal is the answer.
 */
export async function eachReadable<Item, Done>(
  items: readonly Item[],
  work: (item: Item) => Promise<Done>,
): Promise<readonly Done[]> {
  let refusal: unknown;
  const done = await eachOf(items, async (item) => {
    try {
      return { read: await work(item) };
    } catch (error) {
      if (isPermissionRefusal(error)) refusal = error;
      else if (!hasStatus(error, 404)) throw error;
      return undefined;
    }
  });
  const readable = done.filter((each) => each !== undefined);
  if (readable.length === 0 && refusal !== undefined) throw refusal;
  return readable.map(({ read }) => read);
}

export async function listContainers(send: Send, database: string | undefined): Promise<TreeContainersAnswer> {
  const container = (name: string): Container => ({ path: [name], name, level: 0 });
  if (database !== undefined) return { containers: [container(database)] };
  try {
    return { containers: (await listDatabases(send)).map(container) };
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return { containers: [], needsConfiguration: NO_LIST };
  }
}

/** The two parts of a collection's path. */
export function placeOf(path: readonly string[]): { readonly database: string; readonly collection: string } {
  const [database, collection, ...rest] = path;
  if (database === undefined || collection === undefined || rest.length > 0) {
    throw refusedBeforeSend("A collection of Chroma is named by its database and its own name. Nothing was sent.");
  }
  return { database, collection };
}

/** The one database a container is. */
function databaseOf(container: readonly string[]): string {
  const [database, ...rest] = container;
  if (database === undefined || rest.length > 0) {
    throw refusedBeforeSend("The tree of Chroma holds databases and no level under one. Nothing was sent.");
  }
  return database;
}

export async function countObjects(
  send: Send,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  try {
    const count = await countOf(send, { route: "collectionsCount", database: databaseOf(container) });
    return { collection: { count } };
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return { collection: { unavailable: error.message } };
  }
}

export async function listObjects(send: Send, container: readonly string[]): Promise<readonly DatabaseObject[]> {
  const database = databaseOf(container);
  const collections = await listCollections(send, database);
  return collections.map(({ name }) => ({ path: [database, name], name, kind: "collection" }));
}

const SAMPLED_PARTS: ReadonlySet<string> = new Set(["metadatas", "uris"]);

/** The first records of a collection, fewer where they are too large for one answer. */
async function sampleOf(send: Send, place: Place, limit = SAMPLED_RECORDS): Promise<readonly Row[]> {
  try {
    const body = JSON.stringify({ include: [...SAMPLED_PARTS], limit });
    return recordsOfGet((await send({ route: "get", ...place, body })).body, SAMPLED_PARTS, limit).rows;
  } catch (error) {
    if (!isTooLarge(error) || limit === 1) throw error;
    return sampleOf(send, place, Math.floor(limit / 4) || 1);
  }
}

function typeOf(value: unknown): string {
  if (isRawNumber(value)) return "number";
  return Array.isArray(value) ? "array" : typeof value;
}

/** The columns of a sampled record that are no metadata. */
const SAMPLED_OWN: ReadonlySet<string> = new Set(["id", "uri"]);

/** The columns of a read that includes everything, in its order. */
function columnsOf({ dimension }: JsonObject, sample: readonly Row[]): readonly ColumnSchema[] {
  const own = (name: string, type: string): ColumnSchema => ({
    name,
    type,
    nullable: name !== "id",
    isPrimary: name === "id",
  });
  const seen = new Map<string, { readonly types: Set<string>; values: number }>();
  for (const row of sample) {
    for (const [column, value] of row) {
      if (SAMPLED_OWN.has(column)) continue;
      const member = seen.get(column) ?? { types: new Set<string>(), values: 0 };
      if (seen.size < MAX_COLUMNS) seen.set(column, member);
      if (value === null) continue;
      member.types.add(typeOf(value));
      member.values += 1;
    }
  }
  return [
    own("id", "string"),
    own("document", "string"),
    ...(sample.some((row) => typeof row.get("uri") === "string") ? [own("uri", "string")] : []),
    ...(typeof dimension === "number" ? [own("embedding", `float32[${dimension}]`)] : []),
    ...inOrder(seen.keys()).map((name): ColumnSchema => {
      const { types, values } = seen.get(name) as { types: Set<string>; values: number };
      return {
        name,
        type: inOrder(types).join(" | "),
        nullable: values < sample.length,
        isPrimary: false,
        provenance: "sampled",
      };
    }),
  ];
}

async function describeCollection(send: Send, database: string, collection: JsonObject): Promise<ObjectDetail> {
  const name = memberOf(collection, "name");
  if (typeof name !== "string") throw notChroma();
  const sample = await sampleOf(send, { database, id: collectionIdOf(collection.id) });
  return {
    path: [database, name],
    columns: columnsOf(collection, sample),
    indexes: [],
    foreignKeys: [],
  };
}

/** What the server says of the collection `path` names. */
export async function readCollection(send: Send, path: readonly string[]): Promise<JsonObject> {
  const { body } = await send({ route: "collection", ...placeOf(path) });
  if (!isObject(body)) throw notChroma();
  return body;
}

export async function describeOne(send: Send, path: readonly string[]): Promise<ObjectDetail> {
  const { database } = placeOf(path);
  return { ...(await describeCollection(send, database, await readCollection(send, path))), path };
}

export async function describeAll(
  send: Send,
  { container, limit = MAX_DESCRIBED }: { readonly container: readonly string[]; readonly limit?: number },
): Promise<ObjectDetailBatch> {
  const database = databaseOf(container);
  const collections = await listCollections(send, database);
  const details = await eachReadable(collections.slice(0, limit), (collection) =>
    describeCollection(send, database, collection),
  );
  return {
    details,
    ...(collections.length > limit
      ? { truncated: { limit, reason: `The first ${COUNT(limit)} collections of this database are described.` } }
      : {}),
  };
}
