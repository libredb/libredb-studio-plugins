/**
 * Health and the panels the server's own statements can fill. A figure this user may not read is left out and not
 * answered as 0, but for those the contract wants as a number.
 */
import type {
  ActiveSessionDetails,
  DatabaseOverview,
  HealthInfo,
  OverviewMetric,
  StorageStats,
} from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import type { Dialect } from "./connection-options";
import { withoutMark } from "./mark";
import { countOf, isAnswer, MAX_LISTED, recordsOf } from "./objects";
import { type Reader, readOne } from "./reads";
import { bytesOf } from "./sizes";

const MAX_SESSIONS = 200;
const MAX_NODES = 1_000;
const LISTING = "SHOW QUERIES";

/** The version in the server's text, such as 2.0.12, or undefined for another text. */
export function versionOf(text: unknown): string | undefined {
  return typeof text === "string" ? /^\d{1,4}(?:\.\d{1,4}){1,3}(?=$|-)/.exec(text)?.[0] : undefined;
}

export interface ServerVersion {
  readonly version: string | undefined;
  readonly build: string | undefined;
}

export async function readVersion(read: Reader): Promise<ServerVersion> {
  const [row] = recordsOf(await read.whole("SHOW VERSION", 1));
  const build = row?.BuildInfo;
  return {
    version: versionOf(row?.Version),
    build: typeof build === "string" && /^[0-9a-zA-Z.-]{1,64}$/.test(build) ? build : undefined,
  };
}

export async function readHealth(read: Reader): Promise<HealthInfo> {
  const started = performance.now();
  const { version, build } = await readVersion(read);
  const named = version === undefined ? "Apache IoTDB" : `Apache IoTDB ${version}`;
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: build === undefined ? named : `${named} (${build})`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** What `work` reads, or undefined where the server refuses this user or this statement. */
async function stated<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if (isAnswer(error)) return undefined;
    throw error;
  }
}

/** The bytes of each data region with the name of its database. */
async function regionsOf(
  read: Reader,
  dialect: Dialect,
): Promise<readonly (readonly [database: unknown, bytes: number | undefined])[]> {
  if (dialect === "tree") {
    return recordsOf(await read.whole("SHOW DATA REGIONS", MAX_LISTED)).map(({ Database: name, TsFileSize: size }) => [
      name,
      bytesOf(size),
    ]);
  }
  const { rows } = await read.whole(
    `SELECT database, tsfile_size_bytes FROM information_schema.regions WHERE type = 'DataRegion' LIMIT ${MAX_LISTED}`,
    MAX_LISTED,
  );
  return rows.map(([name, size]) => [name, countOf(size)]);
}

/** The databases with what their data regions take on disk; one of no known size is left out. */
export async function readStorage(read: Reader, dialect: Dialect): Promise<readonly StorageStats[]> {
  const sums = new Map<string, number>();
  for (const [name, bytes] of await regionsOf(read, dialect)) {
    if (typeof name === "string" && bytes !== undefined) sums.set(name, (sums.get(name) ?? 0) + bytes);
  }
  return [...sums]
    .toSorted(([, one], [, other]) => other - one)
    .map(([name, sizeBytes]) => ({ name, size: formatBytes(sizeBytes), sizeBytes }));
}

/** The statement of each count. The table model has no series. */
const COUNTS: Readonly<Record<Dialect, Readonly<Partial<Record<"tables" | "databases" | "series", string>>>>> = {
  tree: {
    tables: "COUNT DEVICES root.**",
    databases: "COUNT DATABASES root.**",
    series: "COUNT TIMESERIES root.**",
  },
  table: {
    tables: "SELECT count(*) FROM information_schema.tables WHERE table_type <> 'SYSTEM VIEW'",
    databases: "SELECT count(*) FROM information_schema.databases",
  },
};

export async function readOverview(
  read: Reader,
  dialect: Dialect,
  version: string | undefined,
): Promise<DatabaseOverview> {
  const { tables, databases, series } = COUNTS[dialect];
  const count = async (sql: string | undefined): Promise<number | undefined> =>
    sql === undefined ? undefined : countOf(await stated(readOne(read, sql)));
  const metrics: OverviewMetric[] = [];
  const tableCount = await count(tables);
  for (const [id, label, sql] of [
    ["databases", "Databases", databases],
    ["series", "Series", series],
  ] as const) {
    const value = await count(sql);
    if (value !== undefined) metrics.push({ id, label, value });
  }
  const nodes = await stated(read.whole("SHOW CLUSTER", MAX_NODES));
  if (nodes !== undefined) {
    const isRunning = recordsOf(nodes).every(({ Status: status }) => status === "Running");
    metrics.push({
      id: "nodes",
      label: "Nodes",
      value: nodes.rows.length,
      ...(isRunning ? {} : { status: "warning" }),
    });
  }
  const connections =
    dialect === "tree" ? undefined : await count("SELECT count(*) FROM information_schema.connections");
  const storage = await stated(readStorage(read, dialect));
  const bytes = storage?.length ? storage.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0) : undefined;
  return {
    version: version ?? "N/A",
    uptime: "N/A",
    ...(connections === undefined ? {} : { activeConnections: connections }),
    maxConnections: 0,
    ...(bytes === undefined ? { databaseSize: "N/A" } : { databaseSize: formatBytes(bytes), databaseSizeBytes: bytes }),
    tableCount: tableCount ?? 0,
    indexCount: 0,
    metrics,
  };
}

/** A duration as the panels show it: seconds, minutes or hours to two places. */
function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(2)}s`;
  return seconds < 3_600 ? `${(seconds / 60).toFixed(2)}m` : `${(seconds / 3_600).toFixed(2)}h`;
}

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** The statements that run now, without the one that asks for them. The two models name the columns differently. */
export async function readSessions(read: Reader, limit = MAX_SESSIONS): Promise<readonly ActiveSessionDetails[]> {
  const sessions: ActiveSessionDetails[] = [];
  await read.each(LISTING, (row, places) => {
    const cell = (tree: string, table: string): unknown => row[places.get(tree) ?? places.get(table) ?? -1];
    const query = withoutMark(textOf(cell("Statement", "statement")));
    const pid = textOf(cell("QueryId", "query_id"));
    if (query === LISTING || pid === "" || sessions.length >= Math.min(limit, MAX_SESSIONS)) return;
    const seconds = countOf(cell("ElapsedTime", "elapsed_time")) ?? 0;
    const queryStart = new Date(textOf(cell("Time", "start_time")) || Number.NaN);
    const client = textOf(cell("ClientIp", "client_ip"));
    sessions.push({
      pid,
      user: textOf(cell("User", "user")),
      database: "",
      ...(client === "" ? {} : { clientAddr: client }),
      state: "active",
      activity: "active",
      query,
      ...(Number.isNaN(queryStart.getTime()) ? {} : { queryStart }),
      duration: formatDuration(seconds),
      durationMs: Math.round(seconds * 1_000),
      terminable: false,
    });
  });
  return sessions;
}
