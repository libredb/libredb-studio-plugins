/**
 * Health and the panels the server's own views can fill, of the node that answers unless a label says otherwise. A
 * figure the server does not give is left out and not answered as 0, but for those the contract wants as a number.
 */
import type {
  ActiveSessionDetails,
  DatabaseOverview,
  HealthInfo,
  OverviewMetric,
  StorageStats,
} from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { isAnswer } from "./catalog";
import { productOf } from "./functions";
import { nameValue } from "./names";
import { type Read, readOne, type Row } from "./reads";
import { CLUSTER_INACTIVE, isInactive } from "./refusals";
import { type Cell, Moment } from "./values";

const MAX_SESSIONS = 200;
const MAX_STORAGE = 1_000;
/** The groups and regions whose sizes are read, of which the largest are shown. */
const MAX_SIZES = 10_000;
const MAX_STATEMENT = 2_000;

/** A whole number, however large, or undefined for anything else. */
function countOf(value: Cell | undefined): number | undefined {
  const count = typeof value === "string" && /^\d{1,20}$/.test(value) ? Number(value) : value;
  return typeof count === "number" && Number.isFinite(count) && count >= 0 ? count : undefined;
}

/** The version of the node that answers, such as 2.18.0 of "2.18.0#20260423-sha1:d49adada". */
export async function readVersion(read: Read, node: string): Promise<string | undefined> {
  const text = await readOne(read, `SELECT VERSION FROM SYS.NODES WHERE NODE_ID = ${nameValue(node)}`);
  return typeof text === "string" ? /^(\d{1,4}\.\d{1,4}\.\d{1,4})(?!\d)/.exec(text)?.[1] : undefined;
}

export async function readHealth(read: Read, node: string): Promise<HealthInfo> {
  const started = performance.now();
  let description: string;
  try {
    const version = await readVersion(read, node);
    description = version === undefined ? "Apache Ignite" : `${productOf(version)} ${version}`;
  } catch (error) {
    if (!isInactive(error)) throw error;
    description = `Apache Ignite. ${CLUSTER_INACTIVE}`;
  }
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description,
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** The rows of a statement, or none where the server refuses it. */
async function stated(read: Read, sql: string, most: number): Promise<readonly Row[]> {
  try {
    return (await read(sql, most)).rows;
  } catch (error) {
    if (isAnswer(error)) return [];
    throw error;
  }
}

/** The bytes under each name the server counts as `prefix.<name>.TotalAllocatedSize`. */
async function sizesOf(
  read: Read,
  prefix: string,
): Promise<readonly { readonly name: string; readonly size: number }[]> {
  const [head, tail] = [`${prefix}.`, ".TotalAllocatedSize"];
  const { rows } = await read(
    `SELECT NAME, "VALUE" FROM SYS.METRICS WHERE NAME LIKE '${head}%${tail}' LIMIT ${MAX_SIZES}`,
    MAX_SIZES,
  );
  return rows.flatMap(([name, value]) => {
    const size = countOf(value);
    return typeof name === "string" && size !== undefined
      ? [{ name: name.slice(head.length, -tail.length), size }]
      : [];
  });
}

/** Every group of caches, those without a table among them, the largest first. */
export async function readStorage(read: Read): Promise<readonly StorageStats[]> {
  const sizes = await sizesOf(read, "cacheGroups");
  return sizes
    .toSorted((one, other) => other.size - one.size)
    .slice(0, MAX_STORAGE)
    .map(({ name, size }) => ({ name, size: formatBytes(size), sizeBytes: size }));
}

/** A duration as the panels show it: seconds, minutes or hours to two places. */
function formatDuration(ms: number): string {
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(2)}s`;
  return seconds < 3_600 ? `${(seconds / 60).toFixed(2)}m` : `${(seconds / 3_600).toFixed(2)}h`;
}

export async function readOverview(read: Read, node: string): Promise<DatabaseOverview> {
  const count = async (from: string): Promise<number | undefined> =>
    countOf((await stated(read, `SELECT COUNT(*) FROM SYS.${from}`, 1))[0]?.[0]);
  const version = await readVersion(read, node);
  const [state = []] = await stated(
    read,
    `SELECT UPTIME, HEAP_MEMORY_USED, HEAP_MEMORY_MAX, CUR_CPU_LOAD FROM SYS.NODE_METRICS WHERE NODE_ID = ${nameValue(node)}`,
    1,
  );
  const [uptime, heapUsed, heapMost, load] = state.map(countOf);
  const regions = await sizesOf(read, "io.dataregion").catch((error: unknown) => {
    if (isAnswer(error)) return [];
    throw error;
  });
  const bytes = regions.length === 0 ? undefined : regions.reduce((total, { size }) => total + size, 0);
  const tables = await count("TABLES");
  const indexes = await count("INDEXES");
  const connections = await count("CLIENT_CONNECTIONS");
  const servers = await count("NODES WHERE IS_CLIENT = FALSE");
  const clients = await count("NODES WHERE IS_CLIENT = TRUE");
  const metrics = (
    [
      ["server-nodes", "Server nodes", servers],
      ["client-nodes", "Client nodes", clients],
      ["heap-used", "Heap used", heapUsed, "bytes"],
      ["heap-most", "Heap at most", heapMost, "bytes"],
      ["cpu-load", "CPU load", load === undefined ? undefined : Math.round(load * 1_000) / 10, "percent"],
    ] as const
  ).flatMap(([id, label, value, unit]): OverviewMetric[] =>
    value === undefined ? [] : [{ id, label, value, ...(unit === undefined ? {} : { unit }) }],
  );
  return {
    version: version ?? "N/A",
    uptime: uptime === undefined ? "N/A" : formatDuration(uptime),
    ...(uptime === undefined ? {} : { startTime: new Date(Date.now() - uptime) }),
    ...(connections === undefined ? {} : { activeConnections: connections }),
    maxConnections: 0,
    ...(bytes === undefined ? { databaseSize: "N/A" } : { databaseSize: formatBytes(bytes), databaseSizeBytes: bytes }),
    tableCount: tables ?? 0,
    indexCount: indexes ?? 0,
    metrics,
  };
}

const LISTING = `SELECT QUERY_ID, CAST(SQL AS VARCHAR(${MAX_STATEMENT})), START_TIME, DURATION, INITIATOR_ID FROM SYS.SQL_QUERIES`;
/** A statement without what one of the engines writes anew in its list: quotes, spaces and line ends. */
const bare = (sql: string): string => sql.replace(/[^\w,]/g, "");

/** The statements that run now, without the one that asks for them. */
export async function readSessions(read: Read, limit = MAX_SESSIONS): Promise<readonly ActiveSessionDetails[]> {
  const most = Math.min(limit, MAX_SESSIONS);
  const { rows } = await read(`${LISTING} ORDER BY START_TIME LIMIT ${most + 1}`, most + 1);
  const sessions = rows.flatMap(([id, sql, started, duration, initiator]) => {
    if (typeof id !== "string" || typeof sql !== "string" || bare(sql.slice(0, 500)).startsWith(bare(LISTING)))
      return [];
    const milliseconds = countOf(duration) ?? 0;
    // Such as cli:10.0.0.7:58548@ignite, without a user where nobody signed in.
    const [, address, user = ""] = /^[\w-]+:([^@]+)(?:@([^]*))?$/.exec(String(initiator)) ?? [];
    return [
      {
        pid: id,
        user,
        database: "",
        ...(address === undefined ? {} : { clientAddr: address }),
        state: "active",
        activity: "active" as const,
        query: sql,
        ...(started instanceof Moment ? { queryStart: new Date(started.ms) } : {}),
        duration: formatDuration(milliseconds),
        durationMs: milliseconds,
        terminable: false,
      },
    ];
  });
  return sessions.slice(0, most);
}
