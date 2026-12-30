/**
 * Health and the panels. The server shows its volumes, its buffers, its sessions and a table's pages to members of DBA
 * alone and answers another user with an error of its own: what it did not say is left out, never zero.
 */
import type {
  ActiveSessionDetails,
  DatabaseOverview,
  HealthInfo,
  MonitoringPanelAnswer,
  MonitoringPanelRequest,
  TableStats,
} from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { literal, numberAt, qualified, textAt } from "./catalog-text";
import { CubridError } from "./errors";
import { queryRows, queryTable, type Reading } from "./result";
import { CODE } from "./server-failure";

/** The most sessions, tables and volumes that are read, whatever a panel is asked for. */
const MAX_SESSIONS = 1_000;
export const MAX_TABLES = 2_000;
const MAX_VOLUMES = 1_000;
const UNKNOWN = "N/A";

/** What the panels say of the database beside its figures. */
export interface About {
  readonly database: string;
  readonly version: string;
}

/** A row by the names of its columns. */
type Entry = Readonly<Record<string, unknown>>;

/** The rows of a statement that only members of DBA may send, or undefined where this user is none. */
async function shown(reading: Reading, statement: string): Promise<readonly Entry[] | undefined> {
  try {
    const { names, rows } = await queryTable(reading, statement);
    return rows.map((row) => Object.fromEntries(names.map((name, at) => [name, row[at]])));
  } catch (error) {
    if (error instanceof CubridError && error.facts.engineCode === String(CODE.notShown)) return undefined;
    throw error;
  }
}

const numberIn = (entry: Entry | undefined, name: string): number => numberAt([entry?.[name]], 0);

async function countOf(reading: Reading, from: string): Promise<number> {
  const [row] = await queryRows(reading, `SELECT COUNT(*) FROM ${from}`);
  return numberAt(row ?? [], 0);
}

/** The size of every volume that holds data together. */
async function databaseSize(reading: Reading): Promise<number | undefined> {
  let bytes = 0;
  for (let volume = 0, read = 0; volume !== -1 && read < MAX_VOLUMES; read++) {
    // oxlint-disable-next-line no-await-in-loop -- each volume names the next.
    const answer = await shown(reading, `SHOW VOLUME HEADER OF ${volume}`);
    if (answer === undefined) return undefined;
    const [header] = answer;
    // The volumes of sorts and other passing work hold no data.
    const isPassing = String(header?.Purpose).startsWith("Temporary");
    bytes +=
      (isPassing ? 0 : 1) *
      numberIn(header, "Io_page_size") *
      numberIn(header, "Sector_size_in_pages") *
      numberIn(header, "Num_total_sectors");
    volume = numberIn(header, "Next_volume_id");
  }
  return bytes;
}

/** The connections of clients: the server lists its own work beside them. */
const CLIENTS =
  "SHOW TRANSACTION TABLES WHERE Tran_index > 0 AND Client_type IN ('BROKER', 'READ_ONLY_BROKER', 'SLAVE_ONLY_BROKER', 'CSQL', 'READ_ONLY_CSQL')";

const sizeText = (bytes: number | undefined): string => (bytes === undefined ? UNKNOWN : formatBytes(bytes));

export async function readHealth(reading: Reading, { version, database }: About): Promise<HealthInfo> {
  const started = performance.now();
  await queryRows(reading, "SELECT 1");
  const roundTripMs = Math.round(performance.now() - started);
  const [clients, size] = [await shown(reading, CLIENTS), await databaseSize(reading)];
  const [buffers] = (await shown(reading, "SHOW PAGE BUFFER STATUS")) ?? [];
  return {
    ...(clients === undefined ? {} : { activeConnections: clients.length }),
    databaseSize: sizeText(size),
    cacheHitRatio: buffers === undefined ? UNKNOWN : `${numberIn(buffers, "Hit_rate").toFixed(2)}%`,
    slowQueries: [],
    activeSessions: [],
    description: `CUBRID ${version}, database ${database}`,
    roundTripMs,
  };
}

async function readOverview(reading: Reading, { version }: About): Promise<DatabaseOverview> {
  const [clients, size] = [await shown(reading, CLIENTS), await databaseSize(reading)];
  return {
    version,
    uptime: UNKNOWN,
    ...(clients === undefined ? {} : { activeConnections: clients.length }),
    maxConnections: 0,
    databaseSize: sizeText(size),
    ...(size === undefined ? {} : { databaseSizeBytes: size }),
    tableCount: await countOf(reading, "db_class WHERE is_system_class = 'NO' AND class_type = 'CLASS'"),
    indexCount: await countOf(
      reading,
      "db_index WHERE (owner_name, class_name) IN (SELECT owner_name, class_name FROM db_class WHERE is_system_class = 'NO')",
    ),
  };
}

/** A time of the server's, in milliseconds from a start all of them share, or undefined where it states none. */
function instantOf(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(`${value.replace(" ", "T")}Z`);
  return Number.isNaN(time) ? undefined : time;
}

async function readActiveSessions(
  reading: Reading,
  { database }: About,
  limit: number,
): Promise<readonly ActiveSessionDetails[]> {
  const sessions = await shown(reading, CLIENTS);
  if (sessions === undefined) {
    throw new CubridError("permission", "CUBRID shows its sessions to members of DBA only.", {
      engineCode: String(CODE.notShown),
    });
  }
  const [row] = await queryRows(reading, "SELECT SYS_DATETIME");
  const now = instantOf(row?.[0]) ?? 0;
  const textIn = (entry: Entry, name: string): string => reading.session.shown(String(entry[name] ?? ""));
  return sessions.slice(0, Math.max(1, Math.min(limit, MAX_SESSIONS))).map((entry): ActiveSessionDetails => {
    const [query, transaction] = [instantOf(entry.Query_start_time), instantOf(entry.Tran_start_time)];
    const since = query ?? transaction;
    const durationMs = since === undefined ? 0 : Math.max(0, now - since);
    const [program, host] = [textIn(entry, "Client_program"), textIn(entry, "Client_host")];
    const state = query === undefined ? (transaction === undefined ? "idle" : "in a transaction") : "active";
    return {
      pid: numberIn(entry, "Tran_index"),
      user: textIn(entry, "Client_db_user"),
      database,
      ...(program === "" ? {} : { applicationName: program }),
      ...(host === "" ? {} : { clientAddr: host }),
      state,
      activity: query === undefined ? (transaction === undefined ? "idle" : "other") : "active",
      // The server names no statement of another session.
      query: "",
      duration: `${Math.round(durationMs / 1_000)}s`,
      durationMs,
      terminable: false,
    };
  });
}

async function readTables(reading: Reading, owner: string | undefined): Promise<readonly TableStats[]> {
  const [buffers] = (await shown(reading, "SHOW PAGE BUFFER STATUS")) ?? [];
  const [header] = (await shown(reading, "SHOW VOLUME HEADER OF 0")) ?? [];
  const pageBytes = header === undefined || buffers === undefined ? undefined : numberIn(header, "Io_page_size");
  const rows = await queryRows(
    reading,
    `SELECT owner_name, class_name, partitioned FROM db_class WHERE is_system_class = 'NO' AND class_type = 'CLASS' AND (owner_name, class_name) NOT IN (SELECT owner_name, partition_class_name FROM db_partition)${owner === undefined ? "" : ` AND owner_name = ${literal(owner)}`} ORDER BY owner_name, class_name LIMIT ${MAX_TABLES}`,
  );
  const tables: TableStats[] = [];
  for (const row of rows) {
    const [schemaName, tableName] = [textAt(row, 0), textAt(row, 1)];
    const isPartitioned = row[2] === "YES";
    // oxlint-disable-next-line no-await-in-loop -- one table is asked for after another on the one connection.
    const stats = pageBytes === undefined ? undefined : await heapOf(reading, [schemaName, tableName], isPartitioned);
    const bytes = stats === undefined ? 0 : stats.pages * (pageBytes as number);
    tables.push({
      schemaName,
      tableName,
      ...(stats === undefined ? {} : { rowCount: stats.rows }),
      totalSize: stats === undefined ? UNKNOWN : formatBytes(bytes),
      totalSizeBytes: bytes,
    });
  }
  return tables;
}

/** The pages and the rows of a table, as its header estimates them, or undefined where it is gone or not shown. */
async function heapOf(
  reading: Reading,
  path: readonly string[],
  isPartitioned: boolean,
): Promise<{ readonly pages: number; readonly rows: number } | undefined> {
  let heaps: readonly Entry[] | undefined;
  try {
    heaps = await shown(reading, `SHOW ${isPartitioned ? "ALL " : ""}HEAP HEADER OF ${qualified(path)}`);
  } catch (error) {
    // One table that was dropped meanwhile, or that cannot be read, leaves the others.
    if (error instanceof CubridError && error.kind === "query" && !reading.signal.aborted) return undefined;
    throw error;
  }
  if (heaps === undefined) return undefined;
  const sum = (name: string): number => heaps.reduce((total, heap) => total + numberIn(heap, name), 0);
  return { pages: sum("Estimates_num_pages"), rows: sum("Estimates_num_recs") };
}

export async function readPanel(
  reading: Reading,
  about: About,
  request: MonitoringPanelRequest,
): Promise<MonitoringPanelAnswer> {
  switch (request.panel) {
    case "overview":
      return { overview: await readOverview(reading, about) };
    case "activeSessions":
      return { activeSessions: await readActiveSessions(reading, about, request.limit) };
    case "tables":
      return { tables: await readTables(reading, request.schema) };
    default:
      throw new CubridError("query", "CUBRID answers no such panel here.");
  }
}
