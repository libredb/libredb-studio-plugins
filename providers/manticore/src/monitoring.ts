/**
 * Health and the panels the server's own lists fill. A figure the server refuses is left out and not answered as 0, but
 * for the numbers the contract wants, which Manticore does not keep.
 */
import type {
  ActiveSessionDetails,
  DatabaseOverview,
  HealthInfo,
  OverviewMetric,
  TableStats,
} from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { asked, askedPairs, figureOf } from "./asked";
import type { Send } from "./client";
import { whereAnswered } from "./errors";
import { isName, nameOf } from "./names";
import { listTables, type Table } from "./objects";
import { readVersion } from "./opening";

export async function readHealth(send: Send): Promise<HealthInfo> {
  const started = performance.now();
  const version = await readVersion(send);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `Manticore ${version}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

const MAX_TABLES = 200;
const TABLES_AT_ONCE = 4;
/** The most characters of what a session does that are asked for. */
const MAX_INFO = 400;

/** A duration as the panels show it: milliseconds, seconds, minutes or hours. */
function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(2)}s`;
  return seconds < 3_600 ? `${(seconds / 60).toFixed(2)}m` : `${(seconds / 3_600).toFixed(2)}h`;
}

const UNITS: Readonly<Record<string, number>> = { us: 0.001, ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** The server's own way to write how long something took, in milliseconds. */
function durationOf(text: string): number | undefined {
  const [, count, unit = ""] = /^(\d+(?:\.\d+)?)(us|ms|s|m|h|d)$/.exec(text) ?? [];
  return count === undefined ? undefined : Number(count) * (UNITS[unit] as number);
}

const FIGURES = [
  ["queries", "Queries since the start"],
  ["workers_total", "Threads"],
  ["workers_active", "Threads at work"],
] as const;
/** What a node of a cluster says of it, behind `cluster_<name>_`. */
const CLUSTER_SIZE = /^cluster_(.{1,60})_size$/;

export async function readOverview(send: Send, version: string): Promise<DatabaseOverview> {
  const [status, tables] = await Promise.all([
    whereAnswered(askedPairs(send, "SHOW STATUS", ["Counter", "Value"])),
    listTables(send),
  ]);
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | undefined): void => {
    if (value !== undefined) metrics.push({ id, label, value });
  };
  const countOf = (kind: Table["kind"]): number => tables.filter((table) => table.kind === kind).length;
  metric("tables", "Tables", countOf("table"));
  metric("distributed", "Distributed tables", countOf("distributed"));
  metric("percolate", "Percolate tables", countOf("percolate"));
  for (const [name, label] of FIGURES) metric(name.replaceAll("_", "-"), label, figureOf(status?.get(name)));
  let clusters = 0;
  for (const [name, value] of status ?? []) {
    const cluster = CLUSTER_SIZE.exec(name)?.[1];
    if (cluster !== undefined) metric(`cluster-${++clusters}`, `Nodes of the cluster ${cluster}`, figureOf(value));
  }
  const seconds = figureOf(status?.get("uptime"));
  return {
    version,
    uptime: seconds === undefined ? "N/A" : formatDuration(seconds * 1_000),
    ...(seconds === undefined ? {} : { startTime: new Date(Date.now() - seconds * 1_000) }),
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: tables.length,
    indexCount: 0,
    metrics,
  };
}

const THREADS = [
  ...["TID", "Name", "Proto", "State", "Connection from", "ConnID", "This/prev job time", "Jobs done"],
  ...["Thread status", "Info"],
];

/** The connections the server works for now, without the one that asks. A search on many cores is one of them. */
export async function readSessions(send: Send, limit: number): Promise<readonly ActiveSessionDetails[]> {
  const { rows } = await asked(send, `SHOW THREADS OPTION columns=${MAX_INFO}`, THREADS);
  const sessions = new Map<string, ActiveSessionDetails>();
  for (const [, , protocol, state, address, id, time, , , info] of rows) {
    const pid = String(id);
    if (info === "show_threads" || sessions.has(pid)) continue;
    const durationMs = durationOf(String(time));
    sessions.set(pid, {
      pid,
      user: "",
      database: "Manticore",
      applicationName: String(protocol),
      clientAddr: String(address),
      state: String(state),
      activity: "active",
      query: String(info),
      duration: durationMs === undefined ? String(time) : formatDuration(durationMs),
      durationMs: durationMs ?? 0,
      terminable: false,
    });
  }
  return [...sessions.values()].slice(0, limit);
}

/** The figures of the first tables by name. One that goes while they are read is left out. */
export async function readTables(send: Send): Promise<readonly TableStats[]> {
  const tables = (await listTables(send)).filter(({ name }) => isName(name)).slice(0, MAX_TABLES);
  const stats: (TableStats | undefined)[] = [];
  let next = 0;
  const work = async (): Promise<void> => {
    for (let at = next++; at < tables.length; at = next++) {
      const { name } = tables[at] as Table;
      const asking = askedPairs(send, `SHOW TABLE ${nameOf([name])} STATUS`, ["Variable_name", "Value"]);
      // oxlint-disable-next-line no-await-in-loop -- each of the few workers asks for one table after the other.
      const status = await whereAnswered(asking);
      if (status === undefined) continue;
      const rowCount = figureOf(status.get("indexed_documents") ?? status.get("stored_queries"));
      const bytes = figureOf(status.get("disk_bytes"));
      stats[at] = {
        schemaName: "",
        tableName: name,
        ...(rowCount === undefined ? {} : { rowCount }),
        ...(bytes === undefined ? {} : { tableSizeBytes: bytes, tableSize: formatBytes(bytes) }),
        totalSize: bytes === undefined ? "N/A" : formatBytes(bytes),
        totalSizeBytes: bytes ?? 0,
      };
    }
  };
  await Promise.all(Array.from({ length: TABLES_AT_ONCE }, work));
  return stats.filter((each) => each !== undefined);
}
