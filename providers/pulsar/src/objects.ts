/**
 * The tree: tenants, their namespaces and the topics in each. Nothing here opens a topic, so what only an open topic
 * can tell, how many messages it holds, is not in the tree.
 *
 * The server lists a namespace's topics in three answers, so the counts of the three kinds and their lists are one
 * read, which is kept for a moment for the calls of one refresh.
 */
import type {
  ColumnSchema,
  Container,
  DatabaseObject,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  TreeDescribeManyRequest,
} from "@libredb/provider-sdk/calls";
import { listOf } from "./answer";
import type { Reader } from "./client";
import { MESSAGE_COLUMNS, PARTITION_COLUMNS } from "./entry";
import { isMissing, isPermissionRefusal, PulsarError, refusedBeforeSend } from "./errors";
import { isPlaceName, listedTopic, type Topic, withoutPartition } from "./names";
import { countPartitions } from "./partitions";

export const OBJECT_KINDS = Object.freeze(["topic", "partitioned_topic", "scalable_topic"] as const);
export type ObjectKind = (typeof OBJECT_KINDS)[number];

const isKind = (kind: string): kind is ObjectKind => (OBJECT_KINDS as readonly string[]).includes(kind);

/** How long a listing stands for the calls that follow it, and of how many namespaces one is kept. */
const KEPT_MS = 5_000;
const KEPT = 4;
export const MAX_LISTED = 10_000;
const MAX_DESCRIBED = 200;

const FIRST_LISTED = `the first ${MAX_LISTED.toLocaleString("en-US")} by name`;
const FILL_IN_TENANT = "This user may not list the tenants. Fill in Tenant in the connection.";
const FILL_IN_NAMESPACE =
  "This user may not list the namespaces of the tenant. Fill in Tenant and Namespace in the connection.";
const NO_LEVEL = "The tree of Pulsar has tenants, namespaces and topics. Nothing was sent.";
const NO_TOPIC = "The topic does not exist.";

/** The names of a namespace's topics by kind, in order, at most `MAX_LISTED` of each. */
type Listing = Readonly<Record<ObjectKind, { readonly names: readonly string[]; readonly total: number }>>;

interface Place {
  readonly tenant: string;
  readonly namespace: string;
}

async function listTopics(reader: Reader, { tenant, namespace }: Place): Promise<Listing> {
  const namesOf = (answer: unknown, scheme: string): readonly string[] =>
    listOf(answer).flatMap((name) => listedTopic(name, scheme, tenant, namespace) ?? []);
  const [topics, partitioned, scalable] = await Promise.all([
    reader.read({ name: "topics", tenant, namespace }),
    reader.read({ name: "partitioned", tenant, namespace }),
    reader.read({ name: "scalable", tenant, namespace }).catch((error: unknown) => {
      // A server before 5.0 has no such topics and does not know the request.
      if (isMissing(error, "route")) return [];
      throw error;
    }),
  ]);
  const parents = new Set(namesOf(partitioned, "persistent"));
  // A partition is shown by the topic it belongs to, and one whose topic is not there is a topic like any other.
  const alone = namesOf(topics, "persistent").filter((name) => {
    const { topic: whole } = withoutPartition({ tenant, namespace, topic: name });
    return !parents.has(name) && (whole === name || !parents.has(whole));
  });
  const sorted = (names: readonly string[]) => ({
    names: names.toSorted().slice(0, MAX_LISTED),
    total: names.length,
  });
  return {
    topic: sorted(alone),
    partitioned_topic: sorted([...parents]),
    scalable_topic: sorted(namesOf(scalable, "topic")),
  };
}

export interface Topics {
  /** The topics of a namespace, as the last listing had them where it is recent. */
  list(reader: Reader, place: Place): Promise<Listing>;
}

export function createTopics(now: () => number = () => performance.now()): Topics {
  const kept = new Map<string, { readonly listing: Listing; readonly at: number }>();
  return {
    async list(reader, place) {
      const name = `${place.tenant}/${place.namespace}`;
      const found = kept.get(name);
      if (found !== undefined && now() - found.at < KEPT_MS) return found.listing;
      const listing = await listTopics(reader, place);
      kept.delete(name);
      kept.set(name, { listing, at: now() });
      const [oldest] = kept.keys();
      if (kept.size > KEPT && oldest !== undefined) kept.delete(oldest);
      return listing;
    },
  };
}

function placeOf(container: readonly string[]): Place {
  const [tenant = "", namespace = ""] = container;
  if (container.length !== 2 || !isPlaceName(tenant) || !isPlaceName(namespace)) throw refusedBeforeSend(NO_LEVEL);
  return { tenant, namespace };
}

/** The topic a path of the tree names. */
export function topicOf(path: readonly string[]): Topic {
  const [, , topic = ""] = path;
  if (path.length !== 3) throw refusedBeforeSend(NO_LEVEL);
  return { ...placeOf(path.slice(0, 2)), topic };
}

/** What the server lists, or the sentence that names the field to fill in where the user may not list it. */
async function listed(answer: Promise<unknown>, otherwise: string): Promise<readonly string[]> {
  try {
    return listOf(await answer)
      .filter((name) => typeof name === "string")
      .toSorted();
  } catch (error) {
    throw isPermissionRefusal(error) ? new PulsarError("permission", otherwise) : error;
  }
}

/** What of the tree the connection is limited to. */
export interface Scope {
  readonly tenant: string | undefined;
  readonly namespace: string | undefined;
}

async function listTenants(reader: Reader, { tenant }: Scope): Promise<readonly Container[]> {
  const names = tenant === undefined ? await listed(reader.read({ name: "tenants" }), FILL_IN_TENANT) : [tenant];
  return names.filter(isPlaceName).map((name) => ({ path: [name], name, level: 0 }));
}

async function listNamespaces(reader: Reader, tenant: string, scope: Scope): Promise<readonly Container[]> {
  const own = scope.tenant === tenant ? scope.namespace : undefined;
  const names =
    own === undefined
      ? await listed(reader.read({ name: "namespaces", tenant }), FILL_IN_NAMESPACE)
      : [`${tenant}/${own}`];
  return names
    .filter((name) => name.startsWith(`${tenant}/`))
    .map((name) => name.slice(tenant.length + 1))
    .filter(isPlaceName)
    .map((name) => ({ path: [tenant, name], name, level: 1 }));
}

export function listContainers(
  reader: Reader,
  scope: Scope,
  parent: readonly string[] = [],
): Promise<readonly Container[]> {
  const [tenant] = parent;
  if (tenant === undefined) return listTenants(reader, scope);
  if (parent.length === 1) return listNamespaces(reader, tenant, scope);
  throw refusedBeforeSend(NO_LEVEL);
}

export async function countObjects(
  topics: Topics,
  reader: Reader,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  const place = placeOf(container);
  try {
    const listing = await topics.list(reader, place);
    return Object.fromEntries(
      OBJECT_KINDS.map((kind) => {
        const { names, total } = listing[kind];
        return [kind, { count: names.length, ...(total > names.length ? { sampledFrom: FIRST_LISTED } : {}) }];
      }),
    );
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return Object.fromEntries(OBJECT_KINDS.map((kind) => [kind, { unavailable: error.message }]));
  }
}

async function namesOfKind(topics: Topics, reader: Reader, place: Place, kind: string): Promise<readonly string[]> {
  return isKind(kind) ? (await topics.list(reader, place))[kind].names : [];
}

export async function listObjects(
  topics: Topics,
  reader: Reader,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  const place = placeOf(container);
  const names = await namesOfKind(topics, reader, place, kind);
  return names.map((name) => ({ path: [place.tenant, place.namespace, name], name, kind }));
}

/** The type of each column whose cells are not text. */
const TYPES: Readonly<Record<string, string>> = { partition: "integer", size: "integer", properties: "json" };
const FILLED: ReadonlySet<string> = new Set(["id", "partition"]);

/** The columns of a read of messages, the same for every topic of a kind. */
function columnsOf(kind: ObjectKind): readonly ColumnSchema[] {
  if (kind === "scalable_topic") return [];
  return (kind === "topic" ? MESSAGE_COLUMNS : PARTITION_COLUMNS).map((name) => ({
    name,
    type: Object.hasOwn(TYPES, name) ? (TYPES[name] as string) : "string",
    nullable: !FILLED.has(name),
    isPrimary: name === "id",
  }));
}

const detailOf = (path: readonly string[], kind: ObjectKind): ObjectDetail => ({
  path,
  columns: columnsOf(kind),
  indexes: [],
  foreignKeys: [],
});

/** One topic, which the server is asked for: a name in a path may be gone. */
export async function describeOne(
  topics: Topics,
  reader: Reader,
  path: readonly string[],
  kind: string,
): Promise<ObjectDetail> {
  const topic = topicOf(path);
  if (kind !== "scalable_topic") {
    return detailOf(path, (await countPartitions(reader, topic)) > 0 ? "partitioned_topic" : "topic");
  }
  await requireScalable(topics, reader, topic);
  return detailOf(path, kind);
}

/** Holds a scalable topic to the list, since no other request of the package knows one. */
export async function requireScalable(topics: Topics, reader: Reader, topic: Topic): Promise<void> {
  const { names } = (await topics.list(reader, topic)).scalable_topic;
  if (!names.includes(topic.topic)) throw new PulsarError("query", NO_TOPIC, "topic");
}

export async function describeAll(
  topics: Topics,
  reader: Reader,
  { container, kind, limit = MAX_DESCRIBED }: Omit<TreeDescribeManyRequest, "action">,
): Promise<ObjectDetailBatch> {
  const place = placeOf(container);
  if (!isKind(kind)) return { details: [] };
  const { names, total } = (await topics.list(reader, place))[kind];
  const most = Math.min(limit, MAX_DESCRIBED);
  return {
    details: names.slice(0, most).map((name) => detailOf([place.tenant, place.namespace, name], kind)),
    ...(total > most
      ? { truncated: { limit: most, reason: `The first ${most} of ${total} by name are described.` } }
      : {}),
  };
}
