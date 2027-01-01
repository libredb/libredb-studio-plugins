/**
 * Health and the two panels the server's own answers fill. A figure this key may not read, or the server does not
 * state, is left out and never answered as 0.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric, TableStats } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { figureOf, type JsonObject, memberOf } from "./answer";
import type { Client, Send } from "./client";
import { notTypesense, permitted, TypesenseError } from "./errors";
import { listCollections } from "./objects";
import { shownSentence } from "./shown";

const PANEL_TABLES = 100;
const MAX_VERSION = 64;
/** What `/debug` says of a node that follows the leader of its cluster. */
const FOLLOWER = 4;

type Shows = Client["shows"];

/** The version an answer states, as the package shows it. */
export function versionIn(body: unknown, shows: Shows): string {
  const version = memberOf(body, "version");
  if (typeof version !== "string" || version === "") throw notTypesense();
  return shows(version).slice(0, MAX_VERSION);
}

/** Asks whether the node is ready, which the server refuses to say of one that is not. */
export async function askHealth(send: Send): Promise<void> {
  const { body } = await send({ route: "health" });
  if (typeof memberOf(body, "ok") !== "boolean") throw notTypesense();
}

export async function readHealth(send: Send, shows: Shows): Promise<HealthInfo> {
  const started = performance.now();
  await askHealth(send);
  const roundTripMs = Math.round(performance.now() - started);
  const debug = await permitted(send({ route: "debug" }));
  const follows = figureOf(memberOf(debug?.body, "state")) === FOLLOWER ? ", a follower of its cluster" : "";
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description:
      debug === undefined ? "Typesense" : `Typesense ${shownSentence(versionIn(debug.body, shows))}${follows}`,
    roundTripMs,
  };
}

const documentsIn = (collection: JsonObject): number | undefined => figureOf(collection.num_documents);

/** The collections with the most documents. */
export async function readTables(send: Send): Promise<readonly TableStats[]> {
  return (await listCollections(send))
    .map((collection): TableStats => {
      const rows = documentsIn(collection);
      return {
        schemaName: "",
        tableName: String(collection.name),
        ...(rows === undefined ? {} : { rowCount: rows }),
        totalSize: "N/A",
        totalSizeBytes: 0,
      };
    })
    .sort((left, right) => (right.rowCount ?? 0) - (left.rowCount ?? 0))
    .slice(0, PANEL_TABLES);
}

/** A figure of `metrics.json`, which writes each as a text. */
function measured(body: unknown, name: string): number | undefined {
  const value = memberOf(body, name);
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : figureOf(value);
}

const NOTHING = "This key may not read the server's version, collections, memory or load.";

export async function readOverview(send: Send, shows: Shows): Promise<DatabaseOverview> {
  const [debug, collections, machine, load] = await Promise.all([
    permitted(send({ route: "debug" })),
    permitted(listCollections(send)),
    permitted(send({ route: "metrics" })),
    permitted(send({ route: "stats" })),
  ]);
  if ([debug, collections, machine, load].every((answer) => answer === undefined)) {
    throw new TypesenseError("permission", NOTHING);
  }
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | undefined, more: Partial<OverviewMetric> = {}) => {
    if (value !== undefined) metrics.push({ id, label, value, ...more });
  };
  const bytes = (id: string, label: string, name: string, all?: string) => {
    const total = all === undefined ? undefined : measured(machine?.body, all);
    const detail = total === undefined ? {} : { detail: `of ${formatBytes(total)}` };
    metric(id, label, measured(machine?.body, name), { unit: "bytes", ...detail });
  };
  const loaded = (name: string): number | undefined => figureOf(memberOf(load?.body, name));
  metric("collections", "Collections this key may read", collections?.length);
  metric(
    "documents",
    "Documents in them",
    collections?.reduce((sum, each) => sum + (documentsIn(each) ?? 0), 0),
  );
  bytes("memory", "Memory of Typesense", "typesense_memory_active_bytes");
  bytes("system-memory", "Memory used on the machine", "system_memory_used_bytes", "system_memory_total_bytes");
  bytes("disk", "Disk used on the machine", "system_disk_used_bytes", "system_disk_total_bytes");
  metric("searches", "Searches each second", loaded("search_requests_per_second"));
  metric("search-latency", "Search time, ms", loaded("search_latency_ms"));
  metric("writes", "Writes each second", loaded("write_requests_per_second"));
  metric("pending-writes", "Waiting write batches", loaded("pending_write_batches"));
  return {
    version: debug === undefined ? "N/A" : versionIn(debug.body, shows),
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: collections?.length ?? 0,
    indexCount: 0,
    metrics,
  };
}
