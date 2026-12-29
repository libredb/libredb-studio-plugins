/**
 * Health and the two panels the server's own answers fill. A figure this key may not read, or the server does not
 * state, is left out and never answered as 0.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric, TableStats } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { figureOf, isObject, memberOf } from "./answer";
import type { Answer, Client, Send } from "./client";
import { isPermissionRefusal, MeilisearchError, notMeilisearch, permitted } from "./errors";
import { sizesIn } from "./objects";
import { shownSentence } from "./shown";

const PANEL_TABLES = 100;
const MAX_VERSION = 64;

type Shows = Client["shows"];

/** The version an answer states, as the package shows it. */
export function versionIn(body: unknown, shows: Shows): string {
  const version = memberOf(body, "pkgVersion");
  if (typeof version !== "string" || version === "") throw notMeilisearch();
  return shows(version).slice(0, MAX_VERSION);
}

export async function readHealth(send: Send, shows: Shows): Promise<HealthInfo> {
  const started = performance.now();
  const { body } = await send({ route: "health" });
  const roundTripMs = Math.round(performance.now() - started);
  if (memberOf(body, "status") !== "available") {
    throw new MeilisearchError("database", "The server says that it is not available.");
  }
  const version = await permitted(send({ route: "version" }));
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: version === undefined ? "Meilisearch" : `Meilisearch ${shownSentence(versionIn(version.body, shows))}`,
    roundTripMs,
  };
}

/** The statistics of each index this key may read, by its name. */
function indexesIn(stats: unknown): readonly (readonly [string, unknown])[] {
  const indexes = memberOf(stats, "indexes");
  if (!isObject(indexes)) throw notMeilisearch();
  return Object.entries(indexes);
}

const documentsOf = (stats: unknown): number | undefined => figureOf(memberOf(stats, "numberOfDocuments"));

function statsOf(tableName: string, stats: unknown): TableStats {
  const rows = documentsOf(stats);
  const { documents, index } = sizesIn(stats);
  const total = documents === undefined && index === undefined ? undefined : Math.max(documents ?? 0, index ?? 0);
  return {
    schemaName: "",
    tableName,
    ...(rows === undefined ? {} : { rowCount: rows }),
    ...(documents === undefined ? {} : { tableSizeBytes: documents, tableSize: formatBytes(documents) }),
    ...(index === undefined ? {} : { indexSizeBytes: index, indexSize: formatBytes(index) }),
    totalSize: total === undefined ? "N/A" : formatBytes(total),
    totalSizeBytes: total ?? 0,
  };
}

/** The indexes with the most documents. */
export async function readTables(send: Send): Promise<readonly TableStats[]> {
  const { body } = await send({ route: "stats" });
  return indexesIn(body)
    .map(([name, stats]) => statsOf(name, stats))
    .sort((left, right) => (right.rowCount ?? 0) - (left.rowCount ?? 0))
    .slice(0, PANEL_TABLES);
}

/** How many tasks have `status`, of which one is asked for. */
const tasksWith = (send: Send, status: "enqueued" | "processing"): Promise<Answer> =>
  send({ route: "tasks", params: { statuses: status, limit: "1" } });

export async function readOverview(send: Send, shows: Shows): Promise<DatabaseOverview> {
  const asked = [
    send({ route: "version" }),
    send({ route: "stats" }),
    tasksWith(send, "enqueued"),
    tasksWith(send, "processing"),
  ] as const;
  const [version, stats, waiting, running] = await Promise.all(asked.map(permitted));
  if ([version, stats, waiting, running].every((answer) => answer === undefined)) {
    // Each was refused, so the first says why.
    await asked[0].catch((error: unknown) => {
      throw isPermissionRefusal(error)
        ? new MeilisearchError("permission", "This key may not read the server's version, statistics or tasks.")
        : error;
    });
  }
  const indexes = stats === undefined ? undefined : indexesIn(stats.body);
  const bytes = figureOf(memberOf(stats?.body, "databaseSize"));
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | undefined, unit?: "bytes") => {
    if (value !== undefined) metrics.push({ id, label, value, ...(unit === undefined ? {} : { unit }) });
  };
  metric("indexes", "Indexes this key may read", indexes?.length);
  metric(
    "documents",
    "Documents in them",
    indexes?.reduce((sum, [, each]) => sum + (documentsOf(each) ?? 0), 0),
  );
  metric("used-size", "Used of the database file", figureOf(memberOf(stats?.body, "usedDatabaseSize")), "bytes");
  metric("waiting-tasks", "Waiting tasks", figureOf(memberOf(waiting?.body, "total")));
  metric("running-tasks", "Running tasks", figureOf(memberOf(running?.body, "total")));
  return {
    version: version === undefined ? "N/A" : versionIn(version.body, shows),
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: bytes === undefined ? "N/A" : formatBytes(bytes),
    ...(bytes === undefined ? {} : { databaseSizeBytes: bytes }),
    tableCount: indexes?.length ?? 0,
    indexCount: 0,
    metrics,
  };
}
