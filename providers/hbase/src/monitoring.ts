/**
 * Health and the two panels the server's own answers fill. A figure that cannot be had, or that the server does not
 * state, is left out and never answered as 0.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric, TableStats } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { type ClusterStatus, clusterVersionIn, type RegionLoad, statusIn } from "./answers";
import { shownBytes } from "./bytes";
import type { Send } from "./client";
import { isOfOneAnswer } from "./errors";
import { DEFAULT_NAMESPACE, each, listNamespaces, OWN_NAMESPACE, tablesOf } from "./tables";

const PANEL_TABLES = 200;
const MIB = 1_048_576;

export async function readHealth(send: Send): Promise<HealthInfo> {
  const started = performance.now();
  const { body } = await send({ name: "cluster" });
  const roundTripMs = Math.round(performance.now() - started);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `HBase ${clusterVersionIn(body)}`,
    roundTripMs,
  };
}

/** A figure, or undefined where the server's answer to it cannot be had. */
async function figure<Read>(work: Promise<Read>): Promise<Read | undefined> {
  try {
    return await work;
  } catch (error) {
    if (!isOfOneAnswer(error)) throw error;
    return undefined;
  }
}

const readStatus = async (send: Send): Promise<ClusterStatus> => statusIn((await send({ name: "status" })).body);

/** How many tables there are outside of HBase's own namespace. */
async function countTables(send: Send): Promise<number> {
  const namespaces = (await listNamespaces(send)).filter((name) => name !== OWN_NAMESPACE);
  const counts = await each(namespaces, async (name) => (await tablesOf(send, name))?.length ?? 0);
  return counts.reduce((sum, count) => sum + count, 0);
}

export async function readOverview(send: Send, version: string): Promise<DatabaseOverview> {
  const [status, tables] = await Promise.all([figure(readStatus(send)), figure(countTables(send))]);
  const bytes = status?.loads.reduce((sum, { storeFileMib }) => sum + storeFileMib * MIB, 0);
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | undefined): void => {
    if (value !== undefined) metrics.push({ id, label, value });
  };
  metric("region-servers", "Region servers", status?.live);
  metric("dead-servers", "Dead region servers", status?.dead);
  metric("regions", "Regions", status?.regions);
  metric("requests", "Requests since the regions opened", status?.requests);
  metric("average-load", "Regions per server", status?.averageLoad);
  metric("tables", "Tables", tables);
  return {
    version,
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: bytes === undefined ? "N/A" : formatBytes(bytes),
    ...(bytes === undefined ? {} : { databaseSizeBytes: bytes }),
    tableCount: tables ?? 0,
    indexCount: 0,
    metrics,
  };
}

const COMMA = 0x2c;
/** The namespace and the table of a region, whose name begins with them. A row may hold a comma, and a table's name not. */
function tableOf({ name }: RegionLoad): readonly [namespace: string, table: string] {
  const end = name.indexOf(COMMA);
  const table = shownBytes(end === -1 ? name : name.subarray(0, end));
  const colon = table.indexOf(":");
  return colon === -1 ? [DEFAULT_NAMESPACE, table] : [table.slice(0, colon), table.slice(colon + 1)];
}

/** The largest tables, by the store files and the memory of their regions. HBase keeps no count of rows. */
export async function readTables(send: Send): Promise<readonly TableStats[]> {
  const sizes = new Map<string, { readonly names: ReturnType<typeof tableOf>; mib: number }>();
  for (const load of (await readStatus(send)).loads) {
    const names = tableOf(load);
    const key = names.join(":");
    const size = sizes.get(key) ?? { names, mib: 0 };
    size.mib += load.storeFileMib + load.memStoreMib;
    sizes.set(key, size);
  }
  return [...sizes.values()]
    .sort((left, right) => right.mib - left.mib)
    .slice(0, PANEL_TABLES)
    .map(({ names: [schemaName, tableName], mib }) => ({
      schemaName,
      tableName,
      totalSize: formatBytes(mib * MIB),
      totalSizeBytes: mib * MIB,
    }));
}

/** How many region servers are dead, or undefined where the server does not say it. */
export const countDead = async (send: Send): Promise<number | undefined> => (await figure(readStatus(send)))?.dead;
