/**
 * Health and the three panels: what the connection itself knows, the queries that run now and the slow ones of the
 * last full hour, from Spanner's own statistics. A server without those tables is said to have none.
 */
import type { ActiveSessionDetails, DatabaseOverview, HealthInfo, SlowQueryStats } from "@libredb/provider-sdk/calls";
import { CATALOG } from "./catalog";
import type { Dialect } from "./connection-options";
import { SpannerError } from "./errors";
import { isMissingTable } from "./objects";
import { type ReadScope, readRows, textOf } from "./reads";

const MAX_TEXT = 10_000;
const MAX_ACTIVE = 100;
const MAX_SLOW = 50;
/** The latest time a date can hold, in milliseconds. */
const MAX_TIME = 8.64e15;

const ACTIVE =
  "SELECT q.QUERY_ID, q.START_TIME, q.SESSION_ID, q.TEXT, q.PRIORITY, q.TRANSACTION_TYPE FROM SPANNER_SYS.OLDEST_ACTIVE_QUERIES AS q ORDER BY q.START_TIME LIMIT 100";
const SLOW =
  "SELECT q.TEXT, q.EXECUTION_COUNT, q.AVG_LATENCY_SECONDS, q.AVG_ROWS FROM SPANNER_SYS.QUERY_STATS_TOP_HOUR AS q WHERE q.INTERVAL_END = (SELECT MAX(l.INTERVAL_END) FROM SPANNER_SYS.QUERY_STATS_TOP_HOUR AS l) ORDER BY q.AVG_LATENCY_SECONDS DESC LIMIT 50";

export const NO_STATISTICS = "This server has no SPANNER_SYS statistics. An emulator has none.";

export interface Monitored {
  readonly database: string;
  readonly dialect: Dialect;
  readonly isEmulator: boolean;
}

const versionOf = ({ isEmulator }: Monitored): string => (isEmulator ? "Spanner emulator" : "Google Cloud Spanner");
const numberOf = (value: unknown): number => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
};

export async function readHealth(scope: ReadScope, monitored: Monitored): Promise<HealthInfo> {
  const started = performance.now();
  await readRows(scope, "SELECT 1");
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: versionOf(monitored),
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** What the connection knows, with the number of tables and of indexes, those of the keys among them, as in the tree. */
export async function readOverview(scope: ReadScope, monitored: Monitored): Promise<DatabaseOverview> {
  const [sizes = []] = await readRows(scope, CATALOG[monitored.dialect].sizes);
  return {
    version: versionOf(monitored),
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: numberOf(sizes[0]),
    indexCount: numberOf(sizes[1]),
    metrics: [
      { id: "database", label: "Database", value: monitored.database },
      { id: "dialect", label: "Dialect", value: monitored.dialect === "g" ? "GoogleSQL" : "PostgreSQL" },
    ],
  };
}

async function statistics(scope: ReadScope, sql: string): Promise<readonly (readonly unknown[])[]> {
  try {
    return await readRows(scope, sql);
  } catch (error) {
    if (isMissingTable(error)) throw new SpannerError("query", NO_STATISTICS, error.facts);
    throw error;
  }
}

function durationOf(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(2)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(2)}m`;
  return `${(ms / 3_600_000).toFixed(2)}h`;
}

export async function readActive(
  scope: ReadScope,
  { database }: Monitored,
  limit = MAX_ACTIVE,
): Promise<ActiveSessionDetails[]> {
  const now = Date.now();
  return (await statistics(scope, ACTIVE)).slice(0, limit).map(([id, start, session, text, , transaction]) => {
    const started = Date.parse(textOf(start));
    const isKnown = Number.isFinite(started) && Math.abs(started) <= MAX_TIME;
    // This machine's clock may be behind Spanner's.
    const durationMs = isKnown ? Math.max(0, now - started) : 0;
    const kind = textOf(transaction);
    const details: ActiveSessionDetails = {
      pid: textOf(id) || textOf(session),
      user: "N/A",
      database,
      state: kind === "" ? "RUNNING" : kind,
      activity: "active",
      query: textOf(text).slice(0, MAX_TEXT),
      duration: isKnown ? durationOf(durationMs) : "N/A",
      durationMs,
      terminable: false,
    };
    return isKnown ? Object.assign(details, { queryStart: new Date(started) }) : details;
  });
}

export async function readSlow(scope: ReadScope, limit = MAX_SLOW): Promise<SlowQueryStats[]> {
  return (await statistics(scope, SLOW)).slice(0, limit).map(([text, count, seconds, rows]) => {
    const calls = numberOf(count);
    const avgTime = numberOf(seconds) * 1_000;
    return { query: textOf(text).slice(0, MAX_TEXT), calls, totalTime: calls * avgTime, avgTime, rows: numberOf(rows) };
  });
}
