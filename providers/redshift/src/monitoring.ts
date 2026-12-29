/**
 * Health and the panels.
 *
 * Health asks the server nothing: it is one round trip of the protocol, so that it does not run a query on a server that
 * is paid for by the time it computes. A panel is a query, on views that show a user what is theirs and a superuser
 * all. What the server did not say is left out, never zero. The views pad some of their texts, so each is trimmed.
 */
import type {
  ActiveSessionDetails,
  DatabaseOverview,
  HealthInfo,
  MonitoringPanelAnswer,
  MonitoringPanelRequest,
  SessionActivity,
  SlowQueryStats,
  TableStats,
} from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { type Asking, ask } from "./ask";
import { MalformedError, NO_ROUND_TRIP, connectionError, RedshiftError } from "./errors";
import { unlessStopped } from "./pause";
import { quoted } from "./server-failure";

const HEALTH_MS = 10_000;
const MAX_SESSIONS = 200;
const MAX_QUERIES = 50;
const MAX_TABLES = 1_000;
/** The size of the blocks the server counts a table's size in. */
const BLOCK_BYTES = 1_048_576;
const UNKNOWN = "N/A";
/** The words for a statement that is not over yet. */
const RUNNING = "('planning', 'queued', 'running', 'returning')";

type Row = readonly unknown[];

const rowsOf = async (
  asking: Asking,
  text: string,
  most: number,
  values: readonly string[] = [],
): Promise<readonly Row[]> =>
  (await ask(asking, { text, values, most, tooMany: "The server sent more rows than it was asked for." })).rows;

const textAt = ({ session }: Asking, row: Row, at: number): string => quoted(String(row[at] ?? ""), session.forms);

/** A count, a size or a time, where the server says one. */
function numberAt(row: Row, at: number): number | undefined {
  const cell = row[at];
  const value = typeof cell === "string" && cell.trim() !== "" ? Number(cell) : cell;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export async function readHealth({ session, signal }: Asking): Promise<HealthInfo> {
  const started = performance.now();
  const time = AbortSignal.timeout(HEALTH_MS);
  try {
    await unlessStopped(session.send([]), AbortSignal.any([signal, time]));
  } catch (error) {
    if (!time.aborted || signal.aborted) throw error;
    session.destroy();
    throw connectionError(NO_ROUND_TRIP);
  }
  return {
    databaseSize: UNKNOWN,
    cacheHitRatio: UNKNOWN,
    slowQueries: [],
    activeSessions: [],
    roundTripMs: Math.round(performance.now() - started),
  };
}

async function readOverview(asking: Asking): Promise<DatabaseOverview> {
  const [about] = await rowsOf(asking, "SELECT version()", 1);
  if (about === undefined) throw new MalformedError();
  const [tables = []] = await rowsOf(
    asking,
    "SELECT count(*) FROM svv_redshift_tables WHERE database_name = current_database() AND upper(table_type) = 'TABLE' AND schema_name NOT IN ('pg_catalog', 'information_schema', 'pg_internal', 'pg_automv')",
    1,
  );
  const activeConnections = await readActiveConnections(asking);
  const states = await rowsOf(
    asking,
    `SELECT status, count(*) FROM sys_query_history WHERE status IN ${RUNNING} GROUP BY status`,
    10,
  );
  const counted = new Map(states.map((row) => [textAt(asking, row, 0), numberAt(row, 1) ?? 0]));
  const queued = counted.get("queued") ?? 0;
  const running = [...counted.values()].reduce((sum, count) => sum + count, 0) - queued;
  return {
    version: textAt(asking, about, 0),
    uptime: UNKNOWN,
    ...(activeConnections === undefined ? {} : { activeConnections }),
    maxConnections: 0,
    databaseSize: UNKNOWN,
    tableCount: numberAt(tables, 0) ?? 0,
    indexCount: 0,
    metrics: [
      { id: "running", label: "Running statements", value: running, unit: "count" },
      { id: "queued", label: "Queued statements", value: queued, unit: "count" },
    ],
  };
}

async function readActiveConnections(asking: Asking): Promise<number | undefined> {
  try {
    const [row = []] = await rowsOf(asking, "SELECT count(*) FROM sys_session_history WHERE status = 'active'", 1);
    return numberAt(row, 0);
  } catch (error) {
    // The other figures stand without this one.
    if (error instanceof RedshiftError && asking.session.usable && !asking.signal.aborted) return undefined;
    throw error;
  }
}

const rowsFor = (limit: number, most: number): number => Math.max(1, Math.min(limit, most));

const activityOf = (status: string): SessionActivity =>
  status === "" ? "idle" : status === "queued" ? "waiting" : "active";

async function readActiveSessions(asking: Asking, limit: number): Promise<readonly ActiveSessionDetails[]> {
  const most = rowsFor(limit, MAX_SESSIONS);
  const rows = await rowsOf(
    asking,
    `SELECT s.session_id, s.database_name, u.usename, q.query_text, q.status, DATEDIFF(ms, q.start_time, GETDATE())
FROM sys_session_history s
LEFT JOIN pg_user u ON u.usesysid = TRIM(s.user_id)::int
LEFT JOIN sys_query_history q ON q.session_id = s.session_id AND q.status IN ${RUNNING}
WHERE s.status = 'active'
ORDER BY q.start_time NULLS LAST, s.start_time DESC LIMIT ${most}`,
    most,
  );
  // The server uses the number of a session again, so one can come twice. The latest is first.
  const sessions = new Map<string, ActiveSessionDetails>();
  for (const row of rows) {
    const pid = textAt(asking, row, 0);
    if (sessions.has(pid)) continue;
    const status = textAt(asking, row, 4);
    const durationMs = Math.max(0, numberAt(row, 5) ?? 0);
    sessions.set(pid, {
      pid,
      user: textAt(asking, row, 2),
      database: textAt(asking, row, 1),
      state: status === "" ? "idle" : status,
      activity: activityOf(status),
      query: textAt(asking, row, 3),
      duration: `${Math.floor(durationMs / 1_000)}s`,
      durationMs,
      terminable: false,
    });
  }
  return [...sessions.values()];
}

async function readSlowQueries(asking: Asking, limit: number): Promise<readonly SlowQueryStats[]> {
  const most = rowsFor(limit, MAX_QUERIES);
  const rows = await rowsOf(
    asking,
    `SELECT MAX(query_text), COUNT(*), SUM(execution_time) / 1000.0, AVG(execution_time) / 1000.0, MIN(execution_time) / 1000.0, MAX(execution_time) / 1000.0, SUM(returned_rows), generic_query_hash
FROM sys_query_history
WHERE start_time > DATEADD(day, -1, GETDATE()) AND status = 'success' AND query_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'COPY', 'UNLOAD', 'CTAS')
GROUP BY generic_query_hash
ORDER BY 4 DESC LIMIT ${most}`,
    most,
  );
  return rows.map((row) => {
    const [queryId, minTime, maxTime] = [textAt(asking, row, 7), numberAt(row, 4), numberAt(row, 5)];
    return {
      ...(queryId === "" ? {} : { queryId }),
      query: textAt(asking, row, 0),
      calls: numberAt(row, 1) ?? 0,
      totalTime: numberAt(row, 2) ?? 0,
      avgTime: numberAt(row, 3) ?? 0,
      ...(minTime === undefined ? {} : { minTime }),
      ...(maxTime === undefined ? {} : { maxTime }),
      rows: numberAt(row, 6) ?? 0,
    };
  });
}

async function readTables(asking: Asking, schema: string | undefined): Promise<readonly TableStats[]> {
  let rows: readonly Row[];
  try {
    rows = await rowsOf(
      asking,
      `SELECT "schema", "table", size, tbl_rows, unsorted
FROM svv_table_info${schema === undefined ? "" : ' WHERE "schema" = $1'} ORDER BY size DESC LIMIT ${MAX_TABLES}`,
      MAX_TABLES,
      schema === undefined ? [] : [schema],
    );
  } catch (error) {
    if (!(error instanceof RedshiftError) || error.kind !== "permission") throw error;
    throw new RedshiftError(
      "permission",
      "Only a superuser reads SVV_TABLE_INFO. Ask for GRANT SELECT ON svv_table_info TO <user>.",
      error.facts,
    );
  }
  return rows.map((row) => {
    const [blocks, rowCount, bloatRatio] = [numberAt(row, 2), numberAt(row, 3), numberAt(row, 4)];
    const bytes = (blocks ?? 0) * BLOCK_BYTES;
    return {
      schemaName: textAt(asking, row, 0),
      tableName: textAt(asking, row, 1),
      ...(rowCount === undefined ? {} : { rowCount }),
      totalSize: blocks === undefined ? UNKNOWN : formatBytes(bytes),
      totalSizeBytes: bytes,
      ...(bloatRatio === undefined ? {} : { bloatRatio }),
    };
  });
}

export async function readPanel(asking: Asking, request: MonitoringPanelRequest): Promise<MonitoringPanelAnswer> {
  switch (request.panel) {
    case "overview":
      return { overview: await readOverview(asking) };
    case "slowQueries":
      return { slowQueries: await readSlowQueries(asking, request.limit) };
    case "activeSessions":
      return { activeSessions: await readActiveSessions(asking, request.limit) };
    case "tables":
      return { tables: await readTables(asking, request.schema) };
    default:
      throw new RedshiftError("query", "Redshift answers no such panel here.");
  }
}
