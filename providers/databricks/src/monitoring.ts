/**
 * Health and the three panels the API itself can fill: the warehouse, and the statements Query History holds of it.
 * All of it is read with a GET, so none of it starts the warehouse. A figure Databricks does not state is left out and
 * never answered as 0.
 */
import type {
  ActiveSessionDetails,
  DatabaseOverview,
  HealthInfo,
  OverviewMetric,
  SlowQueryStats,
} from "@libredb/provider-sdk/calls";
import type { JsonObject, Send } from "./client";
import { readWarehouseState, type WarehouseState } from "./opening";
import { notDatabricks } from "./refusals";

/** The statements a panel reads of each state, and the most it shows. */
const RECENT = 100;
const SHOWN = 50;
/** The most of a statement's text a panel shows, in UTF-16 code units. */
const MAX_TEXT = 10_000;
/** The states of a statement that has not ended, each asked for by itself, as the documents advise. */
const ACTIVE = ["QUEUED", "STARTED", "COMPILING", "COMPILED", "RUNNING"] as const;

export interface MonitoringScope {
  readonly send: Send;
  readonly warehouseId: string;
  readonly secretForms: readonly string[];
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");
const countOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

const current = ({ send, warehouseId, secretForms }: MonitoringScope): Promise<WarehouseState | undefined> =>
  readWarehouseState(send, warehouseId, secretForms);

function healthOf(warehouse: WarehouseState | undefined): string {
  if (warehouse === undefined) return "This token may not read the warehouse, so its state is not known.";
  const { state = "of a state Databricks did not state" } = warehouse;
  if (state === "STOPPED") return "Stopped. The first statement starts it.";
  return `The warehouse is ${state.toLowerCase()}.`;
}

export async function readHealth(scope: MonitoringScope): Promise<HealthInfo> {
  const started = performance.now();
  const warehouse = await current(scope);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: healthOf(warehouse),
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** What a session names as its server's version: the channel is all Databricks states of it. */
export function versionOf({ channel, version }: WarehouseState): string {
  return ["Databricks SQL", version, channel === undefined ? undefined : `(${channel})`]
    .filter((part) => part !== undefined)
    .join(" ");
}

export async function readOverview(scope: MonitoringScope): Promise<DatabaseOverview> {
  const warehouse = await current(scope);
  const metrics: OverviewMetric[] = [];
  const add = (id: string, label: string, value: string | number | undefined, detail?: string): void => {
    if (value !== undefined) metrics.push({ id, label, value, ...(detail === undefined ? {} : { detail }) });
  };
  if (warehouse === undefined) add("warehouse", "Warehouse", scope.warehouseId, healthOf(warehouse));
  else {
    const { name, state, size, type, serverless, clusters, autoStopMinutes: minutes } = warehouse;
    add("warehouse", "Warehouse", name ?? scope.warehouseId);
    add("state", "State", state);
    add("size", "Size", size);
    add("type", "Type", serverless ? [type, "serverless"].filter(Boolean).join(", ") : type);
    add("clusters", "Running clusters", clusters);
    add(
      "auto-stop",
      "Stops by itself",
      minutes === 0 ? "Never" : minutes === undefined ? undefined : `after ${minutes} min`,
    );
  }
  return {
    version: warehouse === undefined ? "N/A" : versionOf(warehouse),
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: 0,
    indexCount: 0,
    metrics,
  };
}

/** The last statements of `status` on this warehouse, the newest first. */
async function historyOf({ send, warehouseId }: MonitoringScope, status: string): Promise<readonly JsonObject[]> {
  const query = {
    "filter_by.warehouse_ids": warehouseId,
    "filter_by.statuses": status,
    max_results: String(RECENT),
  };
  const { body } = await send({ operation: "history", query });
  const { res: statements = [] } = body;
  if (!Array.isArray(statements) || !statements.every(isObject)) throw notDatabricks();
  return statements.slice(0, RECENT);
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(2)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(2)}m`;
  return `${(ms / 3_600_000).toFixed(2)}h`;
}

/** The latest time a date can hold, in milliseconds. */
const MAX_TIME = 8.64e15;

export async function readActiveSessions(scope: MonitoringScope, limit = SHOWN): Promise<ActiveSessionDetails[]> {
  const now = Date.now();
  const lists = await Promise.all(ACTIVE.map((status) => historyOf(scope, status)));
  // A statement may pass from one state into the next between two of the lists; the later one stands.
  const statements = new Map(lists.flat().map((statement) => [textOf(statement.query_id), statement] as const));
  return [...statements]
    .map(([id, statement]) => {
      const { status, user_name, query_text, query_start_time_ms } = statement;
      const [state, stated] = [textOf(status), countOf(query_start_time_ms)];
      const started = stated === undefined || stated > MAX_TIME ? undefined : stated;
      // This machine's clock may be behind Databricks'.
      const durationMs = started === undefined ? 0 : Math.max(0, Math.round(now - started));
      return {
        pid: id,
        user: textOf(user_name) || "N/A",
        database: "",
        state,
        activity: state === "RUNNING" ? ("active" as const) : ("waiting" as const),
        query: textOf(query_text).slice(0, MAX_TEXT),
        ...(started === undefined ? {} : { queryStart: new Date(started) }),
        duration: started === undefined ? "N/A" : formatDuration(durationMs),
        durationMs,
        terminable: false,
      };
    })
    .sort((left, right) => right.durationMs - left.durationMs)
    .slice(0, limit);
}

/** The slowest first of the last statements that ended well, each of which ran once. */
export async function readSlowQueries(scope: MonitoringScope, limit = SHOWN): Promise<SlowQueryStats[]> {
  return (await historyOf(scope, "FINISHED"))
    .flatMap(({ query_id, query_text, duration, rows_produced }): SlowQueryStats[] => {
      const took = countOf(duration);
      if (took === undefined) return [];
      const query = textOf(query_text).slice(0, MAX_TEXT);
      const rows = countOf(rows_produced) ?? 0;
      return [{ queryId: textOf(query_id), query, calls: 1, totalTime: took, avgTime: took, rows }];
    })
    .sort((left, right) => right.totalTime - left.totalTime)
    .slice(0, limit);
}
