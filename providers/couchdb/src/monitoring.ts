/**
 * Health and the two panels the server's own answers can fill. A figure this user may not read is left out and not
 * answered as 0, but for the number of databases, which the contract wants as a number. The name of a running task is
 * not shown, since a replication's holds the address of another server.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric, TableStats } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { figureOf, isObject, type JsonObject, memberOf } from "./answer";
import type { Send } from "./client";
import { isPermissionRefusal, notCouchdb } from "./errors";
import { listDatabases } from "./objects";

/** Whether the node serves, is in maintenance mode, or serves and only asks load balancers to leave it out. */
export async function stateOf(send: Send): Promise<"up" | "maintenance" | "not-balanced"> {
  const status = memberOf((await send({ route: "up" })).body, "status");
  if (typeof status !== "string") throw notCouchdb();
  if (status === "ok") return "up";
  return status === "maintenance_mode" ? "maintenance" : "not-balanced";
}

const STATES = {
  up: "",
  maintenance: ", this node is in maintenance mode",
  "not-balanced": ", load balancers leave this node out",
} as const;

export async function readHealth(send: Send, version: string): Promise<HealthInfo> {
  const started = performance.now();
  const state = await stateOf(send);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `CouchDB ${version}${STATES[state]}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** The most databases one request takes the figures of. */
const MAX_INFOS = 100;
const TASKS = ["indexer", "view_compaction", "database_compaction", "replication"] as const;

/** Which databases a panel is about: the connection's one, or all the user may list. */
async function databasesOf(send: Send, database: string | undefined): Promise<readonly string[]> {
  return database === undefined ? listDatabases(send) : [database];
}

/** What the server states of the first of `names`, without one that is gone by then. */
async function infosOf(send: Send, names: readonly string[]): Promise<readonly JsonObject[]> {
  const [first, second] = names;
  if (first === undefined) return [];
  // One database is asked by itself, which its own users may do; many at once are an administrator's to ask for.
  if (second === undefined) {
    const { body } = await send({ route: "database", db: first });
    if (!isObject(body)) throw notCouchdb();
    return [body];
  }
  const keys = names.slice(0, MAX_INFOS);
  const { body } = await send({ route: "databaseInfos", body: JSON.stringify({ keys }) });
  if (!Array.isArray(body)) throw notCouchdb();
  return body.map((each) => memberOf(each, "info")).filter(isObject);
}

/** A figure's answer, or undefined where this user may not ask for it. */
async function stated<Figure>(asked: Promise<Figure>): Promise<Figure | undefined> {
  try {
    return await asked;
  } catch (error) {
    if (isPermissionRefusal(error)) return undefined;
    throw error;
  }
}

/** The sum of the figure `of` reads, or undefined where one database does not state it. */
function sum(infos: readonly JsonObject[], of: (info: JsonObject) => unknown): number | undefined {
  const figures = infos.map((info) => figureOf(of(info)));
  return figures.reduce(
    (total, figure) => (total === undefined || figure === undefined ? undefined : total + figure),
    0,
  );
}

const fileSizeOf = (info: JsonObject): unknown => memberOf(info.sizes, "file");

/** A duration as the panels show it: seconds, minutes or hours to two places. */
function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(2)}s`;
  return seconds < 3_600 ? `${(seconds / 60).toFixed(2)}m` : `${(seconds / 3_600).toFixed(2)}h`;
}

export async function readOverview(
  send: Send,
  { version, database }: { readonly version: string; readonly database: string | undefined },
): Promise<DatabaseOverview> {
  const databases = async () => {
    const names = await databasesOf(send, database);
    // The figures of a part of the databases would be read as those of all.
    return { count: names.length, infos: names.length > MAX_INFOS ? undefined : await infosOf(send, names) };
  };
  const [found, system, membership, tasks] = await Promise.all([
    stated(databases()),
    stated(send({ route: "system" })),
    stated(send({ route: "membership" })),
    stated(send({ route: "tasks" })),
  ]);
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | undefined): void => {
    if (value !== undefined) metrics.push({ id, label, value });
  };
  const infos = found?.infos;
  metric("documents", "Documents", infos && sum(infos, ({ doc_count: count }) => count));
  const nodes = (name: string): number | undefined => {
    const list = memberOf(membership?.body, name);
    return Array.isArray(list) ? list.length : undefined;
  };
  metric("nodes", "Nodes", nodes("cluster_nodes"));
  metric("nodes-connected", "Connected nodes", nodes("all_nodes"));
  if (Array.isArray(tasks?.body)) {
    const types = tasks.body.map((task) => memberOf(task, "type"));
    metric("tasks", "Running tasks", types.length);
    for (const type of TASKS) {
      const running = types.filter((each) => each === type).length;
      if (running > 0) metric(`tasks-${type.replace("_", "-")}`, `Running: ${type.replace("_", " ")}`, running);
    }
  }
  const uptime = figureOf(memberOf(system?.body, "uptime"));
  const bytes = infos && sum(infos, fileSizeOf);
  return {
    version,
    uptime: uptime === undefined ? "N/A" : formatDuration(uptime),
    maxConnections: 0,
    ...(bytes === undefined ? { databaseSize: "N/A" } : { databaseSize: formatBytes(bytes), databaseSizeBytes: bytes }),
    tableCount: found?.count ?? 0,
    indexCount: 0,
    metrics,
  };
}

export async function readTables(send: Send, database: string | undefined): Promise<readonly TableStats[]> {
  const infos = await infosOf(send, await databasesOf(send, database));
  return infos.flatMap((info) => {
    const { db_name: name, doc_count: count, doc_del_count: deleted } = info;
    if (typeof name !== "string") return [];
    const [rowCount, deadRowCount, bytes] = [count, deleted, fileSizeOf(info)].map(figureOf);
    return [
      {
        schemaName: name,
        tableName: "_all_docs",
        ...(rowCount === undefined ? {} : { rowCount }),
        ...(deadRowCount === undefined ? {} : { deadRowCount }),
        ...(bytes === undefined ? {} : { tableSizeBytes: bytes, tableSize: formatBytes(bytes) }),
        totalSize: bytes === undefined ? "N/A" : formatBytes(bytes),
        totalSizeBytes: bytes ?? 0,
      },
    ];
  });
}
