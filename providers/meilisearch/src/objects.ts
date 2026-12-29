/**
 * The tree: the indexes this key may list, flat, each with the fields of its first documents and those the server counts
 * beside them. An index has no schema, so a field's type is what the sampled documents hold.
 */
import {
  type ColumnSchema,
  type DatabaseObject,
  type IndexSchema,
  type KindCount,
  type ObjectDetail,
  type ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { figureOf, isObject, isRawNumber, type JsonObject, memberOf } from "./answer";
import { MAX_IN_FLIGHT, type Send } from "./client";
import {
  hasStatus,
  isHoldingKey,
  isPermissionRefusal,
  isTooLarge,
  MeilisearchError,
  notMeilisearch,
  permitted,
  refusedBeforeSend,
} from "./errors";
import { isIndexName } from "./routes";
import { documentsIn } from "./rows";

const MAX_NAMES = 10_000;
const MAX_DESCRIBED = 200;
/** How many documents a description reads, and how many where those are too large. */
const SAMPLES = [50, 5] as const;
const SAMPLE_MIB = 8;
/** The most fields one description names. */
const MAX_FIELDS = 5_000;

const NOT_LISTED = "This key may not list indexes. Name the index in the request.";
const COUNT = (value: number): string => value.toLocaleString("en-US");

/** The name of each index this key may see, in the server's order. */
export async function listNames(send: Send, most = MAX_NAMES): Promise<readonly string[]> {
  let body: unknown;
  try {
    ({ body } = await send({ route: "indexes", params: { limit: String(most + 1) } }));
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    throw new MeilisearchError("permission", NOT_LISTED, error.status);
  }
  const names = documentsIn(body, "results", most + 1).map(({ uid }) => uid);
  if (!names.every((name) => typeof name === "string" && isIndexName(name))) throw notMeilisearch();
  if (names.length > most) {
    throw new MeilisearchError("query", `This server has more than ${COUNT(most)} indexes, more than the tree lists.`);
  }
  return names as readonly string[];
}

export async function countIndexes(send: Send): Promise<Readonly<Record<string, KindCount>>> {
  try {
    return { index: { count: (await listNames(send)).length } };
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return { index: { unavailable: error.message } };
  }
}

export async function listIndexes(send: Send): Promise<readonly DatabaseObject[]> {
  return (await listNames(send)).map((name) => ({ path: [name], name, kind: "index" }));
}

/** The name a path of the tree holds. */
export function nameOf(path: readonly string[]): string {
  const [name, ...rest] = path;
  if (name === undefined || rest.length > 0) {
    throw refusedBeforeSend("An index of Meilisearch is named by its name alone. Nothing was sent.");
  }
  return name;
}

/** The JSON types a field may be shown with, in the order they are joined. */
const TYPES = ["text", "integer", "number", "boolean", "object", "array"] as const;
type JsonType = (typeof TYPES)[number];

function typeOf(value: unknown): JsonType | undefined {
  if (typeof value === "string") return "text";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (isRawNumber(value)) return /^-?\d+$/.test(value.rawJSON) ? "integer" : "number";
  if (Array.isArray(value)) return "array";
  return isObject(value) ? "object" : undefined;
}

/** The type of a field by what the sampled documents hold: a whole number beside a fraction is a number. */
function typeNamed(name: string, met: ReadonlySet<JsonType>): string {
  if (name === "_geo" && met.size === 1 && met.has("object")) return "geo";
  const shown = TYPES.filter((type) => met.has(type) && !(type === "integer" && met.has("number")));
  return shown.length === 0 ? "unknown" : shown.join(" | ");
}

/** The first documents of an index, fewer where they are large, and none where this key may not read or show them. */
async function sampleOf(send: Send, index: string): Promise<readonly JsonObject[]> {
  for (const limit of SAMPLES) {
    try {
      const request = { route: "fetch", index, body: JSON.stringify({ limit }), maxMib: SAMPLE_MIB } as const;
      // oxlint-disable-next-line no-await-in-loop -- fewer are asked for only where the first ones were too large.
      const answer = await permitted(send(request));
      return answer === undefined ? [] : documentsIn(answer.body, "results", limit);
    } catch (error) {
      // A document may hold the key's text, and its index still has the fields the server counts.
      if (isHoldingKey(error)) return [];
      if (!isTooLarge(error)) throw error;
    }
  }
  return [];
}

function columnsOf(sample: readonly JsonObject[], counted: unknown, key: unknown): readonly ColumnSchema[] {
  const met = new Map<string, Set<JsonType>>();
  const known = (name: string): Set<JsonType> => {
    const types = met.get(name) ?? new Set();
    met.set(name, types);
    return types;
  };
  for (const document of sample) {
    for (const [name, value] of Object.entries(document)) {
      const type = typeOf(value);
      const types = known(name);
      if (type !== undefined) types.add(type);
    }
  }
  // The server counts a field inside an object by its name with dots, and the object's own column holds it.
  const inside = (name: string): boolean => {
    for (let dot = name.indexOf("."); dot !== -1; dot = name.indexOf(".", dot + 1)) {
      if (met.has(name.slice(0, dot))) return true;
    }
    return false;
  };
  for (const name of Object.keys(isObject(counted) ? counted : {})) if (!inside(name)) known(name);
  if (met.size > MAX_FIELDS) {
    throw new MeilisearchError(
      "byte-budget-refusal",
      `This index has more than ${COUNT(MAX_FIELDS)} fields, more than the tree shows.`,
    );
  }
  return [...met].map(([name, types]) => ({
    name,
    type: typeNamed(name, types),
    nullable: name !== key,
    isPrimary: name === key,
    provenance: "sampled",
  }));
}

/** The names a setting lists: a text each, or the patterns of an entry that is an object. */
function namesIn(setting: unknown): string[] {
  if (!Array.isArray(setting)) return [];
  return setting.flatMap((entry: unknown): string[] => {
    if (typeof entry === "string") return [entry];
    const patterns = memberOf(entry, "attributePatterns");
    return Array.isArray(patterns) ? patterns.filter((pattern) => typeof pattern === "string") : [];
  });
}

/** What a filter may name and what a sort may name, as the two indexes of the object. */
function indexesOf(settings: unknown): readonly IndexSchema[] {
  return [
    { name: "filterable", columns: namesIn(memberOf(settings, "filterableAttributes")), unique: false },
    { name: "sortable", columns: namesIn(memberOf(settings, "sortableAttributes")), unique: false },
  ].filter(({ columns }) => columns.length > 0);
}

async function describe(send: Send, index: string): Promise<ObjectDetail> {
  const [{ body }, stats, settings, sample] = await Promise.all([
    send({ route: "index", index }),
    permitted(send({ route: "indexStats", index })),
    permitted(send({ route: "settings", index })),
    sampleOf(send, index),
  ]);
  return {
    path: [index],
    columns: columnsOf(sample, memberOf(stats?.body, "fieldDistribution"), memberOf(body, "primaryKey")),
    indexes: indexesOf(settings?.body),
    foreignKeys: [],
  };
}

export async function describeOne(send: Send, path: readonly string[]): Promise<ObjectDetail> {
  return describe(send, nameOf(path));
}

/**
 * Describes each named index, as many at once as the connection has sockets. One that is gone since it was listed is
 * left out, and so is one this key may not read; where every one is refused, the refusal is thrown. Where the answers
 * pass what one call may take, what was read until then is the answer.
 */
export async function describeAll(send: Send, limit = MAX_DESCRIBED): Promise<ObjectDetailBatch> {
  const names = await listNames(send);
  const asked = names.slice(0, limit);
  const read: (ObjectDetail | undefined)[] = [];
  let next = 0;
  let refusal: MeilisearchError | undefined;
  let over: MeilisearchError | undefined;
  const worker = async (): Promise<void> => {
    while (next < asked.length) {
      const at = next;
      next += 1;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one index after another is what bounds the requests at once.
        read[at] = await describe(send, asked[at] as string);
      } catch (error) {
        if (isPermissionRefusal(error)) refusal ??= error;
        else if (isTooLarge(error)) {
          over ??= error;
          next = asked.length;
        } else if (!hasStatus(error, 404)) {
          next = asked.length;
          throw error;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: MAX_IN_FLIGHT }, worker));
  const details = read.filter((detail) => detail !== undefined);
  if (details.length === 0 && (over ?? refusal) !== undefined) throw over ?? refusal;
  if (over !== undefined) {
    const reason = `${COUNT(details.length)} of the ${COUNT(names.length)} indexes are described: the answers for the others are larger than one call may take.`;
    return { details, truncated: { limit: details.length, reason } };
  }
  return {
    details,
    ...(names.length > limit
      ? { truncated: { limit, reason: `The first ${COUNT(limit)} indexes the server lists are described.` } }
      : {}),
  };
}

/** The bytes of an index's documents and of what is built over them, each undefined where it is not stated. */
export function sizesIn(stats: unknown): {
  readonly documents: number | undefined;
  readonly index: number | undefined;
} {
  return {
    documents: figureOf(memberOf(stats, "rawDocumentDbSize")),
    index: figureOf(memberOf(stats, "indexSize")),
  };
}
