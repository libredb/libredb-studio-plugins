/**
 * Health and the two panels the server's own answers fill. A figure this user may not read, or the server does not
 * state, is left out and never answered as 0.
 *
 * The server's state holds its command line, its paths and its ZooKeeper address too, so the members read out of it
 * are named here one by one.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric, TableStats } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { figureOf, isObject, type JsonObject } from "./answer";
import type { Send, Shows } from "./client";
import { hasStatus, isAccessRefusal, isPermissionRefusal, notSolr, SolrError } from "./errors";
import { eachReadable, listedNames, listNames, type Mode } from "./objects";
import { foundIn } from "./rows";
import { shownSentence } from "./shown";

const PANEL_TABLES = 100;
const BYTES_PER_GB = 1_073_741_824;

export interface Server {
  readonly mode: Mode;
  /** Undefined where this user may not read the server's state. */
  readonly version: string | undefined;
}

/** The member of `value` at `path`, or undefined where there is none. */
function at(value: unknown, ...path: readonly string[]): unknown {
  return path.reduce<unknown>(
    (reached, name) => (isObject(reached) && Object.hasOwn(reached, name) ? reached[name] : undefined),
    value,
  );
}

/** A figure's answer, or undefined where this user may not read it. */
async function stated<Figure>(asked: Promise<Figure>): Promise<Figure | undefined> {
  try {
    return await asked;
  } catch (error) {
    if (!isPermissionRefusal(error)) throw error;
    return undefined;
  }
}

/** `stated` for one figure among others, which a server may ask a sign-in for by itself. */
async function permitted<Figure>(asked: Promise<Figure>): Promise<Figure | undefined> {
  try {
    return await asked;
  } catch (error) {
    if (!isAccessRefusal(error)) throw error;
    return undefined;
  }
}

function serverIn(body: JsonObject, shows: Shows): { readonly mode: Mode; readonly version: string } {
  const version = at(body, "lucene", "solr-spec-version");
  if (typeof version !== "string") throw notSolr();
  return { mode: body.mode === "solrcloud" ? "solrcloud" : "std", version: shows(version) };
}

/**
 * The mode by what this user may list: collections, or cores where a user may list those alone. A SolrCloud lists the
 * replicas of its collections as cores, and says so of each.
 */
async function listedMode(send: Send): Promise<Mode> {
  try {
    if ((await stated(send({ route: "collections" }))) !== undefined) return "solrcloud";
  } catch (error) {
    // A standalone server answers 400 for a request of a SolrCloud.
    if (hasStatus(error, 400)) return "std";
    throw error;
  }
  const cores = at((await stated(send({ route: "cores" })))?.body, "status");
  const listed = isObject(cores) ? Object.values(cores) : [];
  return listed.length > 0 && listed.every((core) => at(core, "cloud") === undefined) ? "std" : "unknown";
}

/** How the server runs. A user who may not read its state has signed in all the same. */
export async function readMode(send: Send, shows: Shows): Promise<Server> {
  const system = await stated(send({ route: "system" }));
  return system === undefined ? { mode: await listedMode(send), version: undefined } : serverIn(system.body, shows);
}

export async function readHealth(send: Send, shows: Shows): Promise<HealthInfo> {
  const started = performance.now();
  const system = await stated(send({ route: "system" }));
  const roundTripMs = Math.round(performance.now() - started);
  const server = system === undefined ? undefined : serverIn(system.body, shows);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description:
      server === undefined
        ? "This user may not read the server's state"
        : `Solr ${shownSentence(server.version)}, ${server.mode === "solrcloud" ? "SolrCloud" : "standalone"}`,
    roundTripMs,
  };
}

/** The sum of `figures`, or undefined where one of them is not stated. */
function sum(figures: readonly (number | undefined)[]): number | undefined {
  return figures.reduce(
    (total, figure) => (total === undefined || figure === undefined ? undefined : total + figure),
    0,
  );
}

/** The bytes the leaders of a collection's shards hold; its other replicas are copies and are not counted. */
async function collectionBytes(send: Send, name: string): Promise<number | undefined> {
  const { body } = await send({ route: "collectionSize", name });
  const shards = at(body, name, "shards");
  if (!isObject(shards)) return undefined;
  const gigabytes = sum(
    Object.values(shards).map((shard) => figureOf(at(shard, "leader", "segInfos", "info", "core", "sizeInGB"))),
  );
  return gigabytes === undefined ? undefined : Math.round(gigabytes * BYTES_PER_GB);
}

/** The documents a search finds, or undefined where a shard is missing from the count. */
async function collectionCount(send: Send, name: string): Promise<number | undefined> {
  try {
    const answer = await send({ route: "select", name, body: '{"query":"*:*","limit":0}' });
    foundIn(answer, 0);
    return answer.partial ? undefined : figureOf(at(answer.body, "response", "numFound"));
  } catch (error) {
    // A shard without a server fails the search, and the collection is one to show all the same.
    if (error instanceof SolrError && (error.status ?? 0) >= 500) return undefined;
    throw error;
  }
}

function statsOf(
  tableName: string,
  { rows, deleted, bytes }: Readonly<Record<"rows" | "deleted" | "bytes", number | undefined>>,
): TableStats {
  const size = bytes === undefined ? "N/A" : formatBytes(bytes);
  return {
    schemaName: "",
    tableName,
    ...(rows === undefined ? {} : { rowCount: rows }),
    ...(deleted === undefined ? {} : { deadRowCount: deleted }),
    ...(bytes === undefined ? {} : { tableSizeBytes: bytes, tableSize: size }),
    totalSize: size,
    totalSizeBytes: bytes ?? 0,
  };
}

function coresIn(body: JsonObject): readonly TableStats[] {
  return listedNames("core", body).map((name) => {
    const figure = (member: string) => figureOf(at(body.status, name, "index", member));
    return statsOf(name, { rows: figure("numDocs"), deleted: figure("deletedDocs"), bytes: figure("sizeInBytes") });
  });
}

export async function readTables(send: Send, mode: Mode): Promise<readonly TableStats[]> {
  if (mode === "std") return coresIn((await send({ route: "coreSizes" })).body).slice(0, PANEL_TABLES);
  const names = await listNames(send, mode, "collection");
  const listed = await permitted(listNames(send, mode, "alias"));
  const aliases = listed === undefined ? undefined : new Set(listed);
  return eachReadable(names.slice(0, PANEL_TABLES), async (name) => {
    const rows = await collectionCount(send, name);
    // Where an alias has the name too, the documents counted are the alias's, and the size would be the collection's.
    // Those names are not known where this user may not list the aliases, so no row has a size then.
    const sized = aliases !== undefined && !aliases.has(name);
    const bytes = sized ? await permitted(collectionBytes(send, name)) : undefined;
    return statsOf(name, { rows, deleted: undefined, bytes });
  });
}

/** What the overview counts: how many collections or cores there are, and the bytes of all, where each could be read. */
async function contentsOf(
  send: Send,
  mode: Mode,
): Promise<{ readonly count: number; readonly bytes: number | undefined } | undefined> {
  if (mode === "unknown") return undefined;
  if (mode === "std") {
    const cores = await permitted(send({ route: "coreSizes" }));
    if (cores === undefined) return undefined;
    const stats = coresIn(cores.body);
    return { count: stats.length, bytes: sum(stats.map(({ tableSizeBytes }) => tableSizeBytes)) };
  }
  const names = await permitted(listNames(send, mode, "collection"));
  if (names === undefined) return undefined;
  if (names.length > PANEL_TABLES) return { count: names.length, bytes: undefined };
  const sizes = await permitted(eachReadable(names, (name) => collectionBytes(send, name)));
  return { count: names.length, bytes: sizes?.length === names.length ? sum(sizes) : undefined };
}

/** Days, hours and minutes, the last alone for a server just started. */
function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const [days, hours] = [Math.floor(minutes / 1_440), Math.floor(minutes / 60) % 24];
  return [days > 0 ? `${days}d` : "", minutes >= 60 ? `${hours}h` : "", `${minutes % 60}m`].filter(Boolean).join(" ");
}

export async function readOverview(send: Send, mode: Mode, shows: Shows): Promise<DatabaseOverview> {
  const cloud = mode === "solrcloud";
  const [system, contents, aliases, cluster] = await Promise.all([
    stated(send({ route: "system" })),
    contentsOf(send, mode),
    cloud ? permitted(listNames(send, mode, "alias")) : undefined,
    cloud ? permitted(send({ route: "liveNodes" })) : undefined,
  ]);
  const jvm = at(system?.body, "jvm");
  const nodes = at(cluster?.body, "cluster", "live_nodes");
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | undefined, unit?: "bytes") => {
    if (value !== undefined) metrics.push({ id, label, value, ...(unit === undefined ? {} : { unit }) });
  };
  metric(cloud ? "collections" : "cores", cloud ? "Collections" : "Cores", contents?.count);
  metric("aliases", "Aliases", aliases?.length);
  metric("live-nodes", "Live nodes", Array.isArray(nodes) ? nodes.length : undefined);
  metric("heap-used", "Heap used, this node", figureOf(at(jvm, "memory", "raw", "used")), "bytes");
  metric("heap-max", "Heap limit, this node", figureOf(at(jvm, "memory", "raw", "max")), "bytes");
  const upTime = figureOf(at(jvm, "jmx", "upTimeMS"));
  const startTime = new Date(String(at(jvm, "jmx", "startTime")));
  const bytes = contents?.bytes;
  return {
    version: system === undefined ? "N/A" : serverIn(system.body, shows).version,
    uptime: upTime === undefined ? "N/A" : duration(upTime),
    ...(Number.isNaN(startTime.getTime()) ? {} : { startTime }),
    maxConnections: 0,
    databaseSize: bytes === undefined ? "N/A" : formatBytes(bytes),
    ...(bytes === undefined ? {} : { databaseSizeBytes: bytes }),
    tableCount: contents?.count ?? 0,
    indexCount: 0,
    metrics,
  };
}
