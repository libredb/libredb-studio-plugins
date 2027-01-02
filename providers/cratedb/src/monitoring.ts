/**
 * Health and the panels the server's system tables fill. A figure this user may not read is left out and not answered
 * as 0, but for the numbers the contract wants, which CrateDB does not keep.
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
import { isOutOfSight } from "./errors";
import { withoutMark } from "./mark";
import { frontOf } from "./read-only";

const MAX_TABLES = 200;
/** The most characters of a running statement that are shown. */
const MAX_QUERY = 10_000;

export async function readHealth(send: Send, version: string): Promise<HealthInfo> {
  const started = performance.now();
  await ask(send, "SELECT 1 AS one");
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `CrateDB ${version}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** A duration as the panels show it: milliseconds, seconds, minutes or hours. */
function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(2)}s`;
  return seconds < 3_600 ? `${(seconds / 60).toFixed(2)}m` : `${(seconds / 3_600).toFixed(2)}h`;
}

/** A time of the server's, or undefined for what is none. */
function timeOf(value: unknown): Date | undefined {
  const time = typeof value === "number" ? new Date(value) : undefined;
  return time === undefined || Number.isNaN(time.getTime()) ? undefined : time;
}

/** A share in percent with one digit behind the point, or undefined for what is no figure. */
const percentOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value * 10) / 10 : undefined;

const OVERVIEW = Object.freeze({
  started: "SELECT pg_postmaster_start_time() AS started",
  kinds:
    "SELECT table_type AS kind, count(*) AS n FROM information_schema.tables WHERE table_schema NOT IN ('sys', 'pg_catalog', 'information_schema') GROUP BY 1",
  storage: "SELECT sum(size) AS bytes, count(*) AS n FROM sys.shards",
  nodes:
    "SELECT count(*) AS n, max(heap['used'] * 100.0 / heap['max']) AS heap, max(fs['total']['used'] * 100.0 / fs['total']['size']) AS disk FROM sys.nodes",
  health: "SELECT sum(missing_shards) AS missing, sum(underreplicated_shards) AS under FROM sys.health",
});

const LARGEST = `SELECT schema_name AS s, table_name AS t, sum(num_docs) FILTER (WHERE "primary") AS n, sum(size) AS bytes FROM sys.shards GROUP BY 1, 2 ORDER BY 4 DESC LIMIT ${MAX_TABLES}`;

/** What the panels ask beside each other, so none of it is told as a session. */
const OF_PANELS: ReadonlySet<unknown> = new Set([...Object.values(OVERVIEW), LARGEST]);

export async function readOverview(send: Send, version: string): Promise<DatabaseOverview> {
  const asked = async (sql: string): Promise<readonly JsonObject[] | undefined> => {
    try {
      return await ask(send, sql);
    } catch (error) {
      if (isOutOfSight(error)) return undefined;
      throw error;
    }
  };
  const [started, kinds, storage, nodes, health] = await Promise.all([
    asked(OVERVIEW.started),
    asked(OVERVIEW.kinds),
    asked(OVERVIEW.storage),
    asked(OVERVIEW.nodes),
    asked(OVERVIEW.health),
  ]);
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | undefined, more: Partial<OverviewMetric> = {}): void => {
    if (value !== undefined) metrics.push({ id, label, value, ...more });
  };
  const countOf = (type: string): number | undefined =>
    kinds && (figureOf(kinds.find(({ kind }) => kind === type)?.n) ?? 0);
  const warned = (count: number | undefined): Partial<OverviewMetric> => (count ? { status: "warning" } : {});
  // No row is no shard, and the sum of none is null.
  const [missing, under] = [health?.[0]?.missing, health?.[0]?.under].map((count) => health && (figureOf(count) ?? 0));
  metric("tables", "Tables", countOf("BASE TABLE"));
  metric("views", "Views", countOf("VIEW"));
  metric("shards", "Shards", figureOf(storage?.[0]?.n));
  metric("missing-shards", "Missing shards", missing, warned(missing));
  metric("under-replicated-shards", "Under-replicated shards", under, warned(under));
  metric("nodes", "Nodes", figureOf(nodes?.[0]?.n));
  metric("heap", "Fullest heap of a node", percentOf(nodes?.[0]?.heap), { unit: "percent" });
  metric("disk", "Fullest disk of a node", percentOf(nodes?.[0]?.disk), { unit: "percent" });
  const startTime = timeOf(started?.[0]?.started);
  const bytes = storage && (figureOf(storage[0]?.bytes) ?? 0);
  return {
    version,
    uptime: startTime === undefined ? "N/A" : formatDuration(Math.max(0, Date.now() - startTime.getTime())),
    ...(startTime === undefined ? {} : { startTime }),
    maxConnections: 0,
    ...(bytes === undefined ? { databaseSize: "N/A" } : { databaseSize: formatBytes(bytes), databaseSizeBytes: bytes }),
    tableCount: countOf("BASE TABLE") ?? 0,
    indexCount: 0,
    metrics,
  };
}

/** The statements whose text is shown. Another one can hold a password or a key. */
const SHOWN: ReadonlySet<string> = new Set(
  "SELECT WITH VALUES SHOW INSERT UPDATE DELETE REFRESH OPTIMIZE ANALYZE".split(" "),
);

/**
 * A running statement as it is shown. What a client sent over the PostgreSQL port can hold several statements in one
 * text, so nothing behind the first semicolon is shown, within quotes or not.
 */
function shownText(text: string): string {
  const { word, explained } = frontOf(text);
  if (!SHOWN.has(explained ?? word)) return `${word} (text not shown)`.trim();
  const end = text.indexOf(";") + 1;
  return end === 0 || text.slice(end).trim() === "" ? text : `${text.slice(0, end)} (the rest is not shown)`;
}

/** The statements that run now, the oldest first, without what the panels ask themselves. */
export async function readSessions(
  send: Send,
  limit: number,
  filtered: (text: string) => string,
): Promise<readonly ActiveSessionDetails[]> {
  const asking = `SELECT id, username, started, stmt, node['name'] AS node FROM sys.jobs ORDER BY started LIMIT ${limit + 1 + OF_PANELS.size}`;
  const rows = (await ask(send, asking)).filter(({ stmt }) => stmt !== asking && !OF_PANELS.has(stmt));
  const sessionOf = ({ id, username, started, stmt, node }: JsonObject): ActiveSessionDetails => {
    const queryStart = timeOf(started);
    const durationMs = queryStart === undefined ? 0 : Math.max(0, Date.now() - queryStart.getTime());
    return {
      pid: String(id),
      user: filtered(String(username ?? "")),
      database: "",
      ...(typeof node === "string" ? { applicationName: filtered(node) } : {}),
      state: "running",
      activity: "active",
      // Read for the password before it is cut, so that no half of one is left at the end.
      query: filtered(shownText(withoutMark(String(stmt ?? ""))).slice(0, 2 * MAX_QUERY)).slice(0, MAX_QUERY),
      ...(queryStart === undefined ? {} : { queryStart }),
      duration: formatDuration(durationMs),
      durationMs,
      terminable: false,
    };
  };
  return rows.slice(0, limit).map(sessionOf);
}

function statsOf({ s, t, n, bytes: size }: JsonObject): TableStats {
  const [rowCount, bytes] = [figureOf(n), figureOf(size)];
  return {
    schemaName: String(s),
    tableName: String(t),
    ...(rowCount === undefined ? {} : { rowCount }),
    ...(bytes === undefined ? {} : { tableSizeBytes: bytes, tableSize: formatBytes(bytes) }),
    totalSize: bytes === undefined ? "N/A" : formatBytes(bytes),
    totalSizeBytes: bytes ?? 0,
  };
}

/** The largest tables. The rows are those of the primary shards, and the bytes are with the replicas. */
export async function readTables(send: Send): Promise<readonly TableStats[]> {
  return (await ask(send, LARGEST)).map(statsOf);
}
