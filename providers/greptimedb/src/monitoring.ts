/**
 * Health and the panels the server's information schema fills. A figure the server refuses is left out and not answered
 * as 0, but for the numbers the contract wants, which GreptimeDB does not keep.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric, TableStats } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { ask, figureOf, type JsonObject } from "./answer";
import type { Send } from "./client";
import { whereAnswered } from "./errors";

const MAX_TABLES = 1_000;
/** What a count of tables stands on that the server refused. */
const NOT_COUNTED = "no table, since the server refused the count";
const MAX_NODES = 1_000;

export async function readHealth(send: Send, version: string): Promise<HealthInfo> {
  const started = performance.now();
  await ask(send, "SELECT 1");
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `GreptimeDB ${version}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** A time of the server's, or undefined for a text that is none. */
function timeOf(value: unknown): Date | undefined {
  const time = typeof value === "string" ? new Date(value) : undefined;
  return time === undefined || Number.isNaN(time.getTime()) ? undefined : time;
}

/** The sum of a figure of each node; the server writes one it does not know as a number below 0. */
function sumOf(nodes: readonly JsonObject[] | undefined, name: string): number | undefined {
  const known = nodes?.flatMap((node) => {
    const figure = figureOf(node[name]);
    return figure === undefined || figure < 0 ? [] : [figure];
  });
  return known === undefined || known.length === 0 ? undefined : known.reduce((sum, figure) => sum + figure, 0);
}

/** The node that answers clients and started first: a server alone, or a frontend of a cluster. */
function frontOf(nodes: readonly JsonObject[] | undefined) {
  const fronts = (nodes ?? []).flatMap((node) => {
    const [start, { peer_type: type, uptime }] = [timeOf(node.start_time), node];
    const isFront = type === "STANDALONE" || type === "FRONTEND";
    return isFront && start !== undefined && start.getTime() > 0 ? [{ start, uptime }] : [];
  });
  return fronts.toSorted((one, other) => one.start.getTime() - other.start.getTime())[0];
}

export async function readOverview(send: Send, version: string): Promise<DatabaseOverview> {
  const asked = (sql: string): Promise<readonly JsonObject[] | undefined> => whereAnswered(ask(send, sql));
  const [nodes, types, regions, flows] = await Promise.all([
    asked(
      `SELECT peer_type, start_time, uptime, total_memory_bytes, memory_usage_bytes, cpu_usage_millicores, total_cpu_millicores FROM information_schema.cluster_info LIMIT ${MAX_NODES}`,
    ),
    asked("SELECT table_type, count(*) AS n FROM information_schema.tables GROUP BY table_type"),
    asked(
      "SELECT count(*) AS n, sum(disk_size) AS bytes, sum(memtable_size) AS memory FROM information_schema.region_statistics",
    ),
    asked("SELECT count(*) AS n FROM information_schema.flows"),
  ]);
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | undefined, more: Partial<OverviewMetric> = {}): void => {
    if (value !== undefined) metrics.push({ id, label, value, ...more });
  };
  const countOf = (type: string): number | undefined =>
    types && (figureOf(types.find(({ table_type: each }) => each === type)?.n) ?? 0);
  metric("views", "Views", countOf("VIEW"));
  metric("flows", "Flows", figureOf(flows?.[0]?.n));
  metric("regions", "Regions", figureOf(regions?.[0]?.n));
  metric("memtable", "Rows not written to disk yet", figureOf(regions?.[0]?.memory), { unit: "bytes" });
  metric("memory", "Memory of the server", sumOf(nodes, "memory_usage_bytes"), { unit: "bytes" });
  metric("memory-total", "Memory the server may use", sumOf(nodes, "total_memory_bytes"), { unit: "bytes" });
  metric("cpu", "CPU in thousandths of a core", sumOf(nodes, "cpu_usage_millicores"));
  if (nodes !== undefined && nodes.length > 1) metric("nodes", "Nodes", nodes.length);
  const front = frontOf(nodes);
  const bytes = figureOf(regions?.[0]?.bytes);
  return {
    version,
    uptime: typeof front?.uptime === "string" && front.uptime !== "" ? front.uptime : "N/A",
    ...(front === undefined ? {} : { startTime: front.start }),
    maxConnections: 0,
    ...(bytes === undefined ? { databaseSize: "N/A" } : { databaseSize: formatBytes(bytes), databaseSizeBytes: bytes }),
    tableCount: countOf("BASE TABLE") ?? 0,
    ...(types === undefined ? { tableCountSampledFrom: NOT_COUNTED } : {}),
    indexCount: 0,
    metrics,
  };
}

/** The largest tables. The rows are those that are stored: versions of one row that are not merged yet are more. */
export async function readTables(send: Send): Promise<readonly TableStats[]> {
  const rows = await ask(
    send,
    `SELECT t.table_schema, t.table_name, sum(s.region_rows) AS row_total, sum(s.disk_size) AS bytes, sum(s.index_size) AS index_bytes FROM information_schema.region_statistics s JOIN information_schema.tables t ON s.table_id = t.table_id GROUP BY t.table_schema, t.table_name ORDER BY bytes DESC, t.table_schema, t.table_name LIMIT ${MAX_TABLES}`,
  );
  return rows.map((row) => {
    const [rowCount, bytes, indexBytes] = [figureOf(row.row_total), figureOf(row.bytes), figureOf(row.index_bytes)];
    return {
      schemaName: String(row.table_schema),
      tableName: String(row.table_name),
      ...(rowCount === undefined ? {} : { rowCount }),
      // The server's size of a table has that of its indexes in it.
      ...(bytes === undefined || indexBytes === undefined
        ? {}
        : { tableSizeBytes: bytes - indexBytes, tableSize: formatBytes(bytes - indexBytes) }),
      ...(indexBytes === undefined ? {} : { indexSizeBytes: indexBytes, indexSize: formatBytes(indexBytes) }),
      totalSize: bytes === undefined ? "N/A" : formatBytes(bytes),
      totalSizeBytes: bytes ?? 0,
    };
  });
}
