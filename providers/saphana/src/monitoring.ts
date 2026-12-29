/**
 * Health and the panels, read from the server's monitoring views. A user without CATALOG READ is shown their own
 * sessions and statements alone and no size, with no error: what the server did not say is left out, never zero.
 */
import type {
  ActiveSessionDetails,
  DatabaseOverview,
  HealthInfo,
  MonitoringPanelAnswer,
  MonitoringPanelRequest,
  SlowQueryStats,
  TableStats,
} from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { literal, numberAt, textAt, textOrNull } from "./catalog-text";
import { HanaError, MalformedError } from "./errors";
import { type Asking, queryRows, type Row } from "./result";

/** The most rows a panel reads, whatever it is asked for. */
const MAX_PANEL_ROWS = 1_000;
const MAX_TABLES = 500;
/** How much of a statement comes with its row; the rest is not read. */
const STATEMENT_CHARACTERS = { mostCharacters: 1_024 };
const UNKNOWN = "N/A";

/** The connections of clients that are open: the server keeps the ones that ended for a while, without a status. */
const REMOTE = "CONNECTION_ID > 0 AND CONNECTION_TYPE = 'Remote' AND CONNECTION_STATUS <> ''";

/** The statement's text as the panel reads it: the server's words are cleaned like every other. */
const shownAt = ({ session }: Asking, row: Row, at: number): string => session.shown(textOrNull(row, at) ?? "");

async function onlyRow(asking: Asking, statement: string): Promise<Row> {
  const [row] = await queryRows(asking, statement);
  if (row === undefined) throw new MalformedError();
  return row;
}

function uptimeText(seconds: number): string {
  const [days, hours, minutes] = [
    Math.floor(seconds / 86_400),
    Math.floor(seconds / 3_600) % 24,
    Math.floor(seconds / 60) % 60,
  ];
  return `${days === 0 ? "" : `${days}d `}${hours}h ${minutes}m`;
}

interface Server {
  readonly database: string;
  readonly version: string;
  readonly uptime: string;
  readonly sizeBytes: number | undefined;
  readonly connections: number | undefined;
}

async function readServer(asking: Asking): Promise<Server> {
  const about = await onlyRow(
    asking,
    "SELECT DATABASE_NAME, VERSION, SECONDS_BETWEEN(START_TIME, CURRENT_TIMESTAMP) FROM SYS.M_DATABASE",
  );
  const [size] = await queryRows(asking, "SELECT USED_SIZE FROM SYS.M_DISK_USAGE WHERE USAGE_TYPE = 'DATA'");
  const sizeBytes = size === undefined ? undefined : numberAt(size, 0);
  const privileges = await queryRows(
    asking,
    "SELECT PRIVILEGE FROM SYS.EFFECTIVE_PRIVILEGES WHERE USER_NAME = CURRENT_USER AND OBJECT_TYPE = 'SYSTEMPRIVILEGE' AND PRIVILEGE = 'CATALOG READ'",
  );
  const connections =
    privileges.length === 0
      ? undefined
      : numberAt(await onlyRow(asking, `SELECT COUNT(*) FROM SYS.M_CONNECTIONS WHERE ${REMOTE}`), 0);
  return {
    database: shownAt(asking, about, 0),
    version: shownAt(asking, about, 1),
    uptime: uptimeText(numberAt(about, 2)),
    // The server writes -1 for a size it does not know.
    sizeBytes: sizeBytes === undefined || sizeBytes < 0 ? undefined : sizeBytes,
    connections,
  };
}

const sizeText = (bytes: number | undefined): string => (bytes === undefined ? UNKNOWN : formatBytes(bytes));

export async function readHealth(asking: Asking): Promise<HealthInfo> {
  const started = performance.now();
  await onlyRow(asking, "SELECT 1 FROM DUMMY");
  const roundTripMs = Math.round(performance.now() - started);
  const { database, version, uptime, sizeBytes, connections } = await readServer(asking);
  return {
    ...(connections === undefined ? {} : { activeConnections: connections }),
    databaseSize: sizeText(sizeBytes),
    cacheHitRatio: UNKNOWN,
    slowQueries: [],
    activeSessions: [],
    uptime,
    description: `SAP HANA ${version}, database ${database}`,
    roundTripMs,
  };
}

async function readOverview(asking: Asking): Promise<DatabaseOverview> {
  const { version, uptime, sizeBytes, connections } = await readServer(asking);
  const counts = await onlyRow(
    asking,
    "SELECT (SELECT COUNT(*) FROM SYS.TABLES WHERE IS_USER_DEFINED_TYPE = 'FALSE'), (SELECT COUNT(*) FROM SYS.INDEXES) FROM DUMMY",
  );
  return {
    version,
    uptime,
    ...(connections === undefined ? {} : { activeConnections: connections }),
    maxConnections: 0,
    databaseSize: sizeText(sizeBytes),
    ...(sizeBytes === undefined ? {} : { databaseSizeBytes: sizeBytes }),
    tableCount: numberAt(counts, 0),
    indexCount: numberAt(counts, 1),
  };
}

const rowsFor = (limit: number): number => Math.max(1, Math.min(limit, MAX_PANEL_ROWS));

const milliseconds = (row: Row, at: number): number => numberAt(row, at) / 1_000;

async function readSlowQueries(asking: Asking, limit: number): Promise<readonly SlowQueryStats[]> {
  const rows = await queryRows(
    asking,
    `SELECT TOP ${rowsFor(limit)} STATEMENT_HASH, STATEMENT_STRING, EXECUTION_COUNT, TOTAL_EXECUTION_TIME, AVG_EXECUTION_TIME, MIN_EXECUTION_TIME, MAX_EXECUTION_TIME, TOTAL_RESULT_RECORD_COUNT FROM SYS.M_SQL_PLAN_CACHE WHERE EXECUTION_COUNT > 0 ORDER BY TOTAL_EXECUTION_TIME DESC`,
    STATEMENT_CHARACTERS,
  );
  return rows.map((row) => ({
    queryId: textAt(row, 0),
    query: shownAt(asking, row, 1),
    calls: numberAt(row, 2),
    totalTime: milliseconds(row, 3),
    avgTime: milliseconds(row, 4),
    minTime: milliseconds(row, 5),
    maxTime: milliseconds(row, 6),
    rows: numberAt(row, 7),
  }));
}

const ACTIVITY: Readonly<Record<string, "active" | "idle">> = Object.freeze({ RUNNING: "active", IDLE: "idle" });

async function readActiveSessions(
  asking: Asking,
  database: string,
  limit: number,
): Promise<readonly ActiveSessionDetails[]> {
  const rows = await queryRows(
    asking,
    `SELECT TOP ${rowsFor(limit)} C.CONNECTION_ID, C.USER_NAME, C.CLIENT_APPLICATION, C.CLIENT_IP, C.CONNECTION_STATUS, SECONDS_BETWEEN(S.LAST_EXECUTED_TIME, CURRENT_TIMESTAMP), S.STATEMENT_STRING FROM SYS.M_CONNECTIONS C LEFT JOIN SYS.M_ACTIVE_STATEMENTS S ON S.CONNECTION_ID = C.CONNECTION_ID AND S.HOST = C.HOST AND S.PORT = C.PORT AND S.STATEMENT_STATUS = 'ACTIVE' WHERE C.CONNECTION_ID > 0 AND C.CONNECTION_TYPE = 'Remote' AND C.CONNECTION_STATUS <> '' ORDER BY C.CONNECTION_STATUS DESC, C.CONNECTION_ID`,
    STATEMENT_CHARACTERS,
  );
  // A connection with several statements comes once for each.
  const sessions = new Map<number, ActiveSessionDetails>();
  for (const row of rows) {
    const pid = numberAt(row, 0);
    if (sessions.has(pid)) continue;
    const state = shownAt(asking, row, 4);
    const [application, address] = [shownAt(asking, row, 2), shownAt(asking, row, 3)];
    const seconds = row[5] === null ? 0 : Math.max(0, numberAt(row, 5));
    sessions.set(pid, {
      pid,
      user: shownAt(asking, row, 1),
      database,
      ...(application === "" ? {} : { applicationName: application }),
      ...(address === "" ? {} : { clientAddr: address }),
      state,
      activity: ACTIVITY[state] ?? "other",
      query: shownAt(asking, row, 6),
      duration: `${seconds}s`,
      durationMs: seconds * 1_000,
      terminable: false,
    });
  }
  return [...sessions.values()];
}

async function readTables(asking: Asking, schema: string | undefined): Promise<readonly TableStats[]> {
  const where =
    schema === undefined
      ? String.raw`SCHEMA_NAME <> 'SYS' AND SCHEMA_NAME NOT LIKE '\_SYS\_%' ESCAPE '\'`
      : `SCHEMA_NAME = ${literal(schema)}`;
  const rows = await queryRows(
    asking,
    `SELECT TOP ${MAX_TABLES} SCHEMA_NAME, TABLE_NAME, RECORD_COUNT, TABLE_SIZE FROM SYS.M_TABLES WHERE ${where} ORDER BY TABLE_SIZE DESC, SCHEMA_NAME, TABLE_NAME`,
  );
  return rows.map((row) => {
    const bytes = row[3] === null ? 0 : numberAt(row, 3);
    return {
      schemaName: textAt(row, 0),
      tableName: textAt(row, 1),
      ...(row[2] === null ? {} : { rowCount: numberAt(row, 2) }),
      totalSize: row[3] === null ? UNKNOWN : formatBytes(bytes),
      totalSizeBytes: bytes,
    };
  });
}

export async function readPanel(
  asking: Asking,
  database: string,
  request: MonitoringPanelRequest,
): Promise<MonitoringPanelAnswer> {
  switch (request.panel) {
    case "overview":
      return { overview: await readOverview(asking) };
    case "slowQueries":
      return { slowQueries: await readSlowQueries(asking, request.limit) };
    case "activeSessions":
      return { activeSessions: await readActiveSessions(asking, database, request.limit) };
    case "tables":
      return { tables: await readTables(asking, request.schema) };
    default:
      throw new HanaError("query", "SAP HANA answers no such panel here.");
  }
}
