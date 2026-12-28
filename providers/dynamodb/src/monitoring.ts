/**
 * Health and the two panels the API itself can fill. A figure the server does not state is left out and never answered
 * as 0. How often a table is read and how much of its capacity is used is CloudWatch's to say, which this package does
 * not read.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric, TableStats } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import type { JsonObject, Send } from "./client";
import { isPermissionRefusal, isUnknownOperation } from "./errors";
import { describeTable, each, indexesOf, listTables } from "./objects";

const PANEL_TABLES = 100;

/** Asks for one table's name, the smallest request: true where the server answers it, false where it refuses the key. */
export async function mayListTables(send: Send): Promise<{ readonly allowed: boolean; readonly empty: boolean }> {
  try {
    const { body } = await send({ operation: "ListTables", body: { Limit: 1 } });
    return { allowed: true, empty: Array.isArray(body.TableNames) && body.TableNames.length === 0 };
  } catch (error) {
    // The server checked the signature before it refused the operation, so the key is one it knows.
    if (!isPermissionRefusal(error)) throw error;
    return { allowed: false, empty: false };
  }
}

export async function readHealth(send: Send): Promise<HealthInfo> {
  const started = performance.now();
  const { allowed } = await mayListTables(send);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: allowed ? "Tables can be listed" : "This key may not list tables",
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** A figure's answer, or undefined where this key may not ask for it or this server does not know it. */
async function stated<Figure>(asked: Promise<Figure>): Promise<Figure | undefined> {
  try {
    return await asked;
  } catch (error) {
    if (isPermissionRefusal(error) || isUnknownOperation(error)) return undefined;
    throw error;
  }
}

const LIMITS = [
  ["AccountMaxReadCapacityUnits", "account-read-capacity", "Account read capacity limit"],
  ["AccountMaxWriteCapacityUnits", "account-write-capacity", "Account write capacity limit"],
  ["TableMaxReadCapacityUnits", "table-read-capacity", "Table read capacity limit"],
  ["TableMaxWriteCapacityUnits", "table-write-capacity", "Table write capacity limit"],
] as const;

export async function readOverview(send: Send): Promise<DatabaseOverview> {
  const [tables, limits] = await Promise.all([
    stated(listTables(send)),
    stated(send({ operation: "DescribeLimits", body: {} })),
  ]);
  const metrics: OverviewMetric[] = [];
  if (tables !== undefined) metrics.push({ id: "tables", label: "Tables", value: tables.length });
  for (const [member, id, label] of LIMITS) {
    const value = limits?.body[member];
    if (typeof value === "number") metrics.push({ id, label, value });
  }
  return {
    version: "N/A",
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: tables?.length ?? 0,
    indexCount: 0,
    metrics,
  };
}

/** The sum of the figures that are stated, or undefined where none is. */
function sum(figures: readonly unknown[]): number | undefined {
  const known = figures.filter((figure) => typeof figure === "number");
  return known.length === 0 ? undefined : known.reduce((total, figure) => total + figure, 0);
}

function statsOf(tableName: string, table: JsonObject): TableStats {
  const rowCount = sum([table.ItemCount]);
  const tableSizeBytes = sum([table.TableSizeBytes]);
  const indexSizeBytes = sum(indexesOf(table).map(({ IndexSizeBytes }) => IndexSizeBytes));
  const totalSizeBytes = sum([tableSizeBytes, indexSizeBytes]);
  return {
    schemaName: "",
    tableName,
    ...(rowCount === undefined ? {} : { rowCount }),
    ...(tableSizeBytes === undefined ? {} : { tableSizeBytes, tableSize: formatBytes(tableSizeBytes) }),
    ...(indexSizeBytes === undefined ? {} : { indexSizeBytes, indexSize: formatBytes(indexSizeBytes) }),
    totalSize: totalSizeBytes === undefined ? "N/A" : formatBytes(totalSizeBytes),
    totalSizeBytes: totalSizeBytes ?? 0,
  };
}

export async function readTables(send: Send): Promise<readonly TableStats[]> {
  const names = await listTables(send);
  return each(names.slice(0, PANEL_TABLES), async (name) => statsOf(name, await describeTable(send, name)));
}
