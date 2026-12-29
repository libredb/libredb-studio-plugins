/**
 * Health and the panels the server's own functions fill. A figure the server refuses is left out and not answered as 0,
 * but for the numbers the contract wants, which QuestDB does not keep.
 */
import type {
  ActiveSessionDetails,
  DatabaseOverview,
  HealthInfo,
  OverviewMetric,
  TableStats,
} from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { ask, figureOf, type JsonObject } from "./answer";
import type { Send } from "./client";
import { whereAnswered } from "./errors";
import { withoutMark } from "./mark";
import { KINDS } from "./objects";

export async function readHealth(send: Send, version: string): Promise<HealthInfo> {
  const started = performance.now();
  await ask(send, "SELECT 1");
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `QuestDB ${version}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

const MAX_TABLES = 1_000;
/** The most characters of a running statement that are shown. */
const MAX_QUERY = 10_000;

/** A duration as the panels show it: milliseconds, seconds, minutes or hours. */
function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(2)}s`;
  return seconds < 3_600 ? `${(seconds / 60).toFixed(2)}m` : `${(seconds / 3_600).toFixed(2)}h`;
}

/** A time of the server's, or undefined for a text that is none. */
function timeOf(value: unknown): Date | undefined {
  const time = typeof value === "string" ? new Date(value) : undefined;
  return time === undefined || Number.isNaN(time.getTime()) ? undefined : time;
}

export async function readOverview(send: Send, version: string): Promise<DatabaseOverview> {
  const asked = (sql: string): Promise<readonly JsonObject[] | undefined> => whereAnswered(ask(send, sql));
  const [started, kinds, storage, memory, waiting] = await Promise.all([
    asked("SELECT pg_postmaster_start_time() started, datediff('s', pg_postmaster_start_time(), now()) seconds"),
    asked("SELECT table_type, count() n FROM tables()"),
    asked("SELECT sum(diskSize) n FROM table_storage()"),
    asked("SELECT memory_tag, bytes FROM memory_metrics() WHERE memory_tag IN ('RSS', 'TOTAL_USED')"),
    asked("SELECT count() n FROM tables() WHERE table_suspended"),
  ]);
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | undefined, more: Partial<OverviewMetric> = {}): void => {
    if (value !== undefined) metrics.push({ id, label, value, ...more });
  };
  const countOf = (letter: string): number | undefined =>
    kinds && (figureOf(kinds.find(({ table_type: type }) => type === letter)?.n) ?? 0);
  metric("tables", "Tables", countOf(KINDS.table.letter));
  metric("views", "Views", countOf(KINDS.view.letter));
  metric("materialized-views", "Materialized views", countOf(KINDS.materialized_view.letter));
  metric("live-views", "Live views", countOf(KINDS.live_view.letter));
  const memoryOf = (tag: string) => figureOf(memory?.find(({ memory_tag: each }) => each === tag)?.bytes);
  metric("memory", "Memory of the server", memoryOf("RSS"), { unit: "bytes" });
  metric("memory-used", "Memory in use by QuestDB", memoryOf("TOTAL_USED"), { unit: "bytes" });
  const suspended = figureOf(waiting?.[0]?.n);
  metric("suspended", "Suspended tables", suspended, suspended ? { status: "warning" } : {});
  const seconds = figureOf(started?.[0]?.seconds);
  const startTime = timeOf(started?.[0]?.started);
  const bytes = figureOf(storage?.[0]?.n);
  return {
    version,
    uptime: seconds === undefined ? "N/A" : formatDuration(seconds * 1_000),
    ...(startTime === undefined ? {} : { startTime }),
    maxConnections: 0,
    ...(bytes === undefined ? { databaseSize: "N/A" } : { databaseSize: formatBytes(bytes), databaseSizeBytes: bytes }),
    tableCount: countOf(KINDS.table.letter) ?? 0,
    indexCount: 0,
    metrics,
  };
}

/** The statements that run now, the oldest first, without the one that asks. */
export async function readSessions(send: Send, limit: number): Promise<readonly ActiveSessionDetails[]> {
  const asking = `SELECT query_id, username, query_start, datediff('T', query_start, now()) ms, state, query FROM query_activity() ORDER BY query_start LIMIT ${limit + 1}`;
  const rows = (await ask(send, asking)).filter(({ query }) => query !== asking);
  return rows.slice(0, limit).map(({ query_id: id, username, query_start: start, ms, state, query }) => {
    const durationMs = Math.max(0, figureOf(ms) ?? 0);
    const queryStart = timeOf(start);
    return {
      pid: String(id),
      user: String(username ?? ""),
      database: "qdb",
      state: String(state ?? ""),
      activity: "active",
      query: withoutMark(String(query ?? "")).slice(0, MAX_QUERY),
      ...(queryStart === undefined ? {} : { queryStart }),
      duration: formatDuration(durationMs),
      durationMs,
      terminable: false,
    };
  });
}

export async function readTables(send: Send): Promise<readonly TableStats[]> {
  const rows = await ask(
    send,
    `SELECT s.tableName, s.rowCount, s.diskSize FROM table_storage() s JOIN tables() t ON s.tableName = t.table_name WHERE t.table_type != 'V' ORDER BY s.diskSize DESC LIMIT ${MAX_TABLES}`,
  );
  return rows.map(({ tableName, rowCount: rows, diskSize }) => {
    const [rowCount, bytes] = [figureOf(rows), figureOf(diskSize)];
    return {
      schemaName: "",
      tableName: String(tableName),
      ...(rowCount === undefined ? {} : { rowCount }),
      ...(bytes === undefined ? {} : { tableSizeBytes: bytes, tableSize: formatBytes(bytes) }),
      totalSize: bytes === undefined ? "N/A" : formatBytes(bytes),
      totalSizeBytes: bytes ?? 0,
    };
  });
}
