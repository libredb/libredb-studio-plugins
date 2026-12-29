/**
 * Health and the panels the server's own tables can fill. A figure this user may not read is left out and not answered
 * as 0, but for those the contract wants as a number.
 */
import type {
  ActiveSessionDetails,
  DatabaseOverview,
  HealthInfo,
  OverviewMetric,
  StorageStats,
} from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { countOf, isAnswer } from "./objects";
import { type Read, readOne, type Row } from "./reads";

const MAX_SESSIONS = 200;
const MAX_STORAGE = 1_000;
const KIB = 1_024;

/** The version in the server's text, such as 3.4.4.2 of "3.4.4.2.community", or undefined for another text. */
export function versionOf(text: unknown): string | undefined {
  return typeof text === "string" ? /^(\d{1,4}(?:\.\d{1,4}){2,3})(?:\.[a-z]{1,20})?$/.exec(text)?.[1] : undefined;
}

export async function readHealth(read: Read): Promise<HealthInfo> {
  const started = performance.now();
  const version = versionOf(await readOne(read, "SELECT server_version()"));
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: version === undefined ? "TDengine" : `TDengine ${version}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** The one row of a statement, or no cell at all where this user may not read it. */
async function stated(read: Read, sql: string): Promise<Row> {
  try {
    return (await read(sql, 1)).rows[0] ?? [];
  } catch (error) {
    if (isAnswer(error)) return [];
    throw error;
  }
}

export async function readStorage(read: Read): Promise<readonly StorageStats[]> {
  const { rows } = await read(
    `SELECT db_name, sum(data1 + data2 + data3 + table_meta + cache_rdb) kb, sum(wal_size) wal_kb FROM information_schema.ins_disk_usage GROUP BY db_name ORDER BY kb DESC LIMIT ${MAX_STORAGE}`,
    MAX_STORAGE,
  );
  return rows.flatMap(([name, data, wal]) => {
    const [size, log] = [countOf(data), countOf(wal)];
    if (typeof name !== "string" || size === undefined) return [];
    return [
      {
        name,
        size: formatBytes(size * KIB),
        sizeBytes: size * KIB,
        ...(log === undefined ? {} : { walSize: formatBytes(log * KIB), walSizeBytes: log * KIB }),
      },
    ];
  });
}

/** The bytes of all databases, or undefined where this user may not read them. */
async function storedBytes(read: Read): Promise<number | undefined> {
  try {
    return (await readStorage(read)).reduce((total, { sizeBytes }) => total + sizeBytes, 0);
  } catch (error) {
    if (isAnswer(error)) return undefined;
    throw error;
  }
}

/** A duration as the panels show it: seconds, minutes or hours to two places. */
function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(2)}s`;
  return seconds < 3_600 ? `${(seconds / 60).toFixed(2)}m` : `${(seconds / 3_600).toFixed(2)}h`;
}

/**
 * When the node that runs longest started, and the server's own time. The uptime the server states of its cluster goes
 * on through a restart and moves every five minutes, so it is not asked for.
 */
const STARTED =
  "SELECT reboot_time, now() FROM information_schema.ins_dnodes WHERE reboot_time > 0 ORDER BY reboot_time LIMIT 1";

/** The start and the seconds since, or undefined while no node has told when it started. */
function startOf([rebooted, now]: Row): { readonly at: Date; readonly seconds: number } | undefined {
  const [at, until] = [rebooted, now].map((time) => new Date(typeof time === "string" ? time : Number.NaN)) as [
    Date,
    Date,
  ];
  const seconds = (until.getTime() - at.getTime()) / 1_000;
  return seconds >= 0 ? { at, seconds } : undefined;
}

export async function readOverview(read: Read, version: string): Promise<DatabaseOverview> {
  const count = async (sql: string): Promise<number | undefined> => countOf((await stated(read, sql))[0]);
  const started = startOf(await stated(read, STARTED));
  const bytes = await storedBytes(read);
  const tables = await count("SELECT count(*) FROM information_schema.ins_tables WHERE type != 'SYSTEM_TABLE'");
  const connections = await count("SELECT count(*) FROM performance_schema.perf_connections");
  const metrics: OverviewMetric[] = [];
  for (const [id, label, table] of [
    ["supertables", "Supertables", "ins_stables"],
    ["databases", "Databases", "ins_databases"],
    ["streams", "Streams", "ins_streams"],
  ] as const) {
    const value = await count(`SELECT count(*) FROM information_schema.${table}`);
    if (value !== undefined) metrics.push({ id, label, value });
  }
  const [nodes, ready] = (
    await stated(
      read,
      "SELECT count(*), sum(CASE WHEN `status` = 'ready' THEN 1 ELSE 0 END) FROM information_schema.ins_dnodes",
    )
  ).map(countOf);
  if (nodes !== undefined) {
    metrics.push({ id: "nodes", label: "Nodes", value: nodes, ...(ready === nodes ? {} : { status: "warning" }) });
  }
  return {
    version,
    uptime: started === undefined ? "N/A" : formatDuration(started.seconds),
    ...(started === undefined ? {} : { startTime: started.at }),
    ...(connections === undefined ? {} : { activeConnections: connections }),
    maxConnections: 0,
    ...(bytes === undefined ? { databaseSize: "N/A" } : { databaseSize: formatBytes(bytes), databaseSizeBytes: bytes }),
    tableCount: tables ?? 0,
    indexCount: 0,
    metrics,
  };
}

const LISTING =
  "SELECT kill_id, `user`, user_app, user_ip, create_time, exec_usec, sql FROM performance_schema.perf_queries ORDER BY create_time LIMIT";

/** The statements that run now, without the one that asks for them. */
export async function readSessions(read: Read, limit = MAX_SESSIONS): Promise<readonly ActiveSessionDetails[]> {
  const most = Math.min(limit, MAX_SESSIONS);
  const { rows } = await read(`${LISTING} ${most + 1}`, most + 1);
  const sessions = rows.flatMap(([id, user, application, address, started, microseconds, sql]) => {
    if (typeof id !== "string" || typeof sql !== "string" || sql.startsWith(LISTING)) return [];
    const milliseconds = (countOf(microseconds) ?? 0) / 1_000;
    const queryStart = new Date(typeof started === "string" ? started : Number.NaN);
    return [
      {
        pid: id,
        user: typeof user === "string" ? user : "",
        database: "",
        ...(typeof application === "string" && application !== "" ? { applicationName: application } : {}),
        ...(typeof address === "string" && address !== "" ? { clientAddr: address } : {}),
        state: "active",
        activity: "active" as const,
        query: sql,
        ...(Number.isNaN(queryStart.getTime()) ? {} : { queryStart }),
        duration: formatDuration(milliseconds / 1_000),
        durationMs: Math.round(milliseconds),
        terminable: false,
      },
    ];
  });
  return sessions.slice(0, most);
}
