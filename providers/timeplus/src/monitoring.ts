/**
 * Health and the panels the server's own tables fill. A figure the server refuses is left out and not answered as 0,
 * but for the numbers the contract wants, which Proton does not keep.
 */
import type {
  ActiveSessionDetails,
  DatabaseOverview,
  HealthInfo,
  OverviewMetric,
  SlowQueryStats,
  StorageStats,
  TableStats,
} from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { ask, figureOf, type JsonObject } from "./answer";
import type { Send } from "./client";
import { hasCode, whereAnswered } from "./errors";
import { asText } from "./names";
import { SYSTEM_DATABASES } from "./objects";
import { withoutAddressSecrets } from "./secrets";
import { quotedText } from "./refusals";
import { readStatement } from "./statement";

const MAX_SESSIONS = 200;
const MAX_TABLES = 1_000;
const MAX_SLOW = 50;
const MAX_DISKS = 100;
/** The most characters of a statement that are shown. */
const MAX_QUERY = 2_000;
/** What the server names the statement of a materialized view, which has no user. */
const VIEW_ID = ".mv-";

/** A duration as the panels show it: milliseconds, seconds, minutes or hours. */
function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(2)}s`;
  return seconds < 3_600 ? `${(seconds / 60).toFixed(2)}m` : `${(seconds / 3_600).toFixed(2)}h`;
}

const numberOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : figureOf(value);

/** Somebody's statement as a panel shows it: of one that may define something with a password, only its first words. */
function shownStatement(value: unknown, secretForms: readonly string[]): string {
  const text = String(value ?? "");
  const { kind, tokens } = readStatement(text.slice(0, MAX_QUERY));
  if (kind === "other") {
    const words = tokens.slice(0, 3).filter((token) => token.kind === "word");
    return `${words.map((token) => token.value).join(" ")} ...`.trimStart();
  }
  return quotedText(withoutAddressSecrets(text), secretForms).slice(0, MAX_QUERY);
}

export async function readHealth(send: Send, version: string): Promise<HealthInfo> {
  const started = performance.now();
  const [row] = await ask(send, "SELECT uptime() AS seconds");
  const roundTripMs = Math.round(performance.now() - started);
  const seconds = numberOf(row?.seconds);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `Timeplus Proton ${version}`,
    ...(seconds === undefined ? {} : { uptime: formatDuration(seconds * 1_000) }),
    roundTripMs,
  };
}

/** The sum over the parts in use. `WHERE active` leaves out every part of a stream that has one no longer in use. */
const sumOfActive = (column: string): string => `sum_if(${column}, active)`;

export async function readOverview(send: Send, version: string): Promise<DatabaseOverview> {
  const asked = async (sql: string): Promise<JsonObject | undefined> => (await whereAnswered(ask(send, sql)))?.[0];
  const [objects, running, stored, memory, most, failed, up] = await Promise.all([
    asked(
      `SELECT count_if(engine = 'Stream') AS streams, count_if(engine = 'View') AS views, count_if(engine = 'MaterializedView') AS materialized_views, count_if(engine IN ('ExternalStream', 'ExternalTable')) AS external FROM system.tables WHERE database NOT IN ${SYSTEM_DATABASES}`,
    ),
    asked(
      `SELECT count_if(query_id NOT LIKE '${VIEW_ID}%') AS queries, count_if(query_id LIKE '${VIEW_ID}%') AS views FROM system.processes`,
    ),
    asked(`SELECT ${sumOfActive("bytes_on_disk")} AS bytes FROM system.parts`),
    asked("SELECT value FROM system.asynchronous_metrics WHERE metric = 'MemoryResident'"),
    asked("SELECT value FROM system.server_settings WHERE name = 'max_connections'"),
    asked("SELECT count() AS n FROM system.v_failed_mat_views"),
    asked("SELECT uptime() AS seconds"),
  ]);
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: unknown, more: Partial<OverviewMetric> = {}): void => {
    const figure = numberOf(value);
    if (figure !== undefined) metrics.push({ id, label, value: figure, ...more });
  };
  metric("streams", "Streams", objects?.streams);
  metric("views", "Views", objects?.views);
  metric("materialized-views", "Materialized views", objects?.materialized_views);
  metric("external-streams", "External streams", objects?.external);
  // The statement that asks is one of them.
  const statements = numberOf(running?.queries);
  metric("statements", "Running statements", statements === undefined ? undefined : Math.max(0, statements - 1));
  metric("running-views", "Running materialized views", running?.views);
  metric("failed-views", "Failed materialized views", failed?.n, numberOf(failed?.n) ? { status: "warning" } : {});
  metric("memory", "Memory of the server", memory?.value, { unit: "bytes" });
  const [seconds, bytes] = [numberOf(up?.seconds), numberOf(stored?.bytes)];
  return {
    version,
    uptime: seconds === undefined ? "N/A" : formatDuration(seconds * 1_000),
    maxConnections: numberOf(most?.value) ?? 0,
    ...(bytes === undefined ? { databaseSize: "N/A" } : { databaseSize: formatBytes(bytes), databaseSizeBytes: bytes }),
    tableCount: numberOf(objects?.streams) ?? 0,
    indexCount: 0,
    metrics,
  };
}

/** The statements that run now, the longest first, without the one that asks. The server lists no INSERT. */
export async function readSessions(
  send: Send,
  limit: number,
  secretForms: readonly string[],
): Promise<readonly ActiveSessionDetails[]> {
  const most = Math.min(limit, MAX_SESSIONS);
  const asking = `SELECT query_id, user, elapsed, query, current_database, address FROM system.processes WHERE query NOT LIKE '%FROM system.processes WHERE query NOT LIKE%' ORDER BY elapsed DESC LIMIT ${most}`;
  return (await ask(send, asking)).map(
    ({ query_id: id, user, elapsed, query, current_database: database, address }) => {
      const durationMs = Math.max(0, Math.round((numberOf(elapsed) ?? 0) * 1_000));
      return {
        pid: String(id),
        user: String(id).startsWith(VIEW_ID) ? "materialized view" : String(user ?? ""),
        database: String(database ?? ""),
        clientAddr: String(address ?? ""),
        state: "running",
        activity: "active",
        query: shownStatement(query, secretForms),
        duration: formatDuration(durationMs),
        durationMs,
        terminable: false,
      };
    },
  );
}

/** The statements that took longest since yesterday. The server makes the table they stand in only some time after its start. */
export async function readSlowQueries(
  send: Send,
  limit: number,
  secretForms: readonly string[],
): Promise<readonly SlowQueryStats[]> {
  const asking = `SELECT query_id, query_duration_ms, result_rows, query FROM system.query_log WHERE type = 'QueryFinish' AND query_kind IN ('Select', 'Insert') AND event_date >= yesterday() ORDER BY query_duration_ms DESC LIMIT ${Math.min(limit, MAX_SLOW)}`;
  const rows = await ask(send, asking).catch((error: unknown) => {
    if (hasCode(error, 60)) return [];
    throw error;
  });
  return rows.map(({ query_id: id, query_duration_ms: ms, result_rows: read, query }) => {
    const time = numberOf(ms) ?? 0;
    return {
      queryId: String(id),
      query: shownStatement(query, secretForms),
      calls: 1,
      totalTime: time,
      avgTime: time,
      rows: numberOf(read) ?? 0,
    };
  });
}

export async function readTables(send: Send, schema: string | undefined): Promise<readonly TableStats[]> {
  const inSchema = schema === undefined ? `NOT IN ${SYSTEM_DATABASES}` : `= ${asText(schema)}`;
  const rows = await ask(
    send,
    `SELECT database, table, ${sumOfActive("rows")} AS row_count, ${sumOfActive("bytes_on_disk")} AS bytes FROM system.parts WHERE database ${inSchema} GROUP BY database, table HAVING row_count > 0 ORDER BY bytes DESC, database, table LIMIT ${MAX_TABLES}`,
  );
  return rows.map(({ database, table, row_count: count, bytes: size }) => {
    const [rowCount, bytes = 0] = [numberOf(count), numberOf(size)];
    return {
      schemaName: String(database),
      tableName: String(table),
      ...(rowCount === undefined ? {} : { rowCount }),
      tableSizeBytes: bytes,
      tableSize: formatBytes(bytes),
      totalSize: formatBytes(bytes),
      totalSizeBytes: bytes,
    };
  });
}

export async function readStorage(send: Send): Promise<readonly StorageStats[]> {
  const rows = await ask(send, `SELECT name, path, free_space, total_space FROM system.disks LIMIT ${MAX_DISKS}`);
  return rows.map(({ name, path, free_space: free, total_space: total }) => {
    const [sizeBytes = 0, freeBytes = 0] = [numberOf(total), numberOf(free)];
    return {
      name: String(name),
      location: String(path),
      size: formatBytes(sizeBytes),
      sizeBytes,
      ...(sizeBytes > 0 ? { usagePercent: Math.round(((sizeBytes - freeBytes) / sizeBytes) * 1_000) / 10 } : {}),
    };
  });
}
