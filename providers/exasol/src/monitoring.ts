/**
 * Health and the panels, from the views of SYS and EXA_STATISTICS every user may read. A figure this user may not read
 * is left out and not answered as 0, but for those the contract wants as a number.
 */
import type {
  ActiveSessionDetails,
  DatabaseOverview,
  HealthInfo,
  OverviewMetric,
  SessionActivity,
  StorageStats,
  TableStats,
} from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { isAnswer } from "./errors";
import { nameValue } from "./names";
import { countOf } from "./objects";
import { type Read, readOne, type Row } from "./reads";
import { serverText } from "./server-text";

const MAX_SESSIONS = 200;
const MAX_FIGURES = 1_000;
const MIB = 1_048_576;
/** What the server names the command of a session that carries out none. */
const NO_COMMAND = "NOT SPECIFIED";
/** The sessions but the server's own, whose number is always 4, and the one that asks. */
const OTHER_SESSIONS = "FROM SYS.EXA_ALL_SESSIONS WHERE SESSION_ID <> 4 AND SESSION_ID <> CURRENT_SESSION";

const textOf = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export async function readHealth(read: Read, secretForms: readonly string[]): Promise<HealthInfo> {
  const started = performance.now();
  const version = await readOne(
    read,
    "SELECT PARAM_VALUE FROM SYS.EXA_METADATA WHERE PARAM_NAME = 'databaseProductVersion'",
  );
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `Exasol ${serverText(textOf(version), secretForms)}`.trim(),
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** The one row of a statement, or no cell at all where this user may not read it or there is none. */
async function stated(read: Read, sql: string): Promise<Row> {
  try {
    return (await read(sql, 1))[0] ?? [];
  } catch (error) {
    if (isAnswer(error)) return [];
    throw error;
  }
}

/** A figure with places behind its point, which the server writes as text. */
function figureOf(value: unknown): number | undefined {
  const figure = typeof value === "string" && /^\d+(\.\d+)?$/.test(value) ? Number(value) : value;
  return typeof figure === "number" && Number.isFinite(figure) ? figure : undefined;
}

export async function readOverview(read: Read, version: string): Promise<DatabaseOverview> {
  const count = async (sql: string): Promise<number | undefined> => countOf((await stated(read, sql))[0]);
  const connections = await count(`SELECT COUNT(*) ${OTHER_SESSIONS}`);
  const tables = await count("SELECT COUNT(*) FROM SYS.EXA_ALL_TABLES");
  const bytes = await count("SELECT SUM(MEM_OBJECT_SIZE) FROM SYS.EXA_ALL_OBJECT_SIZES WHERE OBJECT_TYPE = 'SCHEMA'");
  const [cpu, memory] = (
    await stated(
      read,
      "SELECT CPU, TEMP_DB_RAM FROM EXA_STATISTICS.EXA_MONITOR_LAST_DAY ORDER BY MEASURE_TIME DESC LIMIT 1",
    )
  ).map(figureOf);
  const metrics: OverviewMetric[] = [];
  if (cpu !== undefined) metrics.push({ id: "cpu", label: "CPU", value: cpu, unit: "percent" });
  if (memory !== undefined) {
    metrics.push({
      id: "temporary-memory",
      label: "Temporary memory",
      value: Math.round(memory * MIB),
      unit: "bytes",
    });
  }
  return {
    version,
    uptime: "N/A",
    ...(connections === undefined ? {} : { activeConnections: connections }),
    maxConnections: 0,
    ...(bytes === undefined ? { databaseSize: "N/A" } : { databaseSize: formatBytes(bytes), databaseSizeBytes: bytes }),
    tableCount: tables ?? 0,
    indexCount: 0,
    metrics,
  };
}

/** The seconds of a duration such as 1:02:03. */
function secondsOf(duration: string): number {
  const [, hours, minutes, seconds] = /^(\d+):(\d{2}):(\d{2})$/.exec(duration) ?? [];
  return Number(hours ?? 0) * 3_600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0);
}

function activityOf(status: string, isWaiting: boolean): SessionActivity {
  if (isWaiting) return "waiting";
  if (status === "IDLE") return "idle";
  return status.startsWith("EXECUTE") ? "active" : "other";
}

export async function readSessions(read: Read, limit = MAX_SESSIONS): Promise<readonly ActiveSessionDetails[]> {
  const most = Math.min(limit, MAX_SESSIONS);
  const rows = await read(
    `SELECT SESSION_ID, USER_NAME, STATUS, COMMAND_NAME, DURATION, ACTIVITY, CLIENT ${OTHER_SESSIONS} ORDER BY LOGIN_TIME DESC LIMIT ${most}`,
    most,
  );
  return rows.map(([id, user, status, command, duration, activity, client]) => {
    const isWaiting = textOf(activity).startsWith("Waiting for session");
    return {
      pid: String(id),
      user: textOf(user),
      database: "",
      ...(textOf(client) === "" ? {} : { applicationName: textOf(client) }),
      state: textOf(status),
      activity: activityOf(textOf(status), isWaiting),
      query: textOf(command) === NO_COMMAND ? "" : textOf(command),
      duration: textOf(duration),
      durationMs: secondsOf(textOf(duration)) * 1_000,
      ...(isWaiting ? { blocked: true, waitEvent: textOf(activity) } : {}),
      terminable: false,
    };
  });
}

export async function readTables(read: Read, schema: string | undefined): Promise<readonly TableStats[]> {
  const where = schema === undefined ? "" : ` WHERE T.TABLE_SCHEMA = ${nameValue(schema)}`;
  const rows = await read(
    `SELECT T.TABLE_SCHEMA, T.TABLE_NAME, T.TABLE_ROW_COUNT, S.MEM_OBJECT_SIZE FROM SYS.EXA_ALL_TABLES T LEFT JOIN SYS.EXA_ALL_OBJECT_SIZES S ON S.OBJECT_ID = T.TABLE_OBJECT_ID${where} ORDER BY S.MEM_OBJECT_SIZE DESC NULLS LAST LIMIT ${MAX_FIGURES}`,
    MAX_FIGURES,
  );
  return rows.map(([schemaName, tableName, count, size]) => {
    const [rowCount, bytes] = [countOf(count), countOf(size)];
    return {
      schemaName: String(schemaName),
      tableName: String(tableName),
      ...(rowCount === undefined ? {} : { rowCount }),
      totalSize: bytes === undefined ? "N/A" : formatBytes(bytes),
      totalSizeBytes: bytes ?? 0,
    };
  });
}

export async function readStorage(read: Read): Promise<readonly StorageStats[]> {
  const rows = await read(
    `SELECT OBJECT_NAME, MEM_OBJECT_SIZE FROM SYS.EXA_ALL_OBJECT_SIZES WHERE OBJECT_TYPE = 'SCHEMA' ORDER BY MEM_OBJECT_SIZE DESC NULLS LAST LIMIT ${MAX_FIGURES}`,
    MAX_FIGURES,
  );
  return rows.flatMap(([name, size]) => {
    const sizeBytes = countOf(size);
    return sizeBytes === undefined ? [] : [{ name: String(name), size: formatBytes(sizeBytes), sizeBytes }];
  });
}
