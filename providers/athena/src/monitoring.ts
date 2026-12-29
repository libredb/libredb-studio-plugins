/**
 * Health and the three panels the API itself can fill: the workgroup, and the last statements it ran, whoever sent
 * them. None of it runs a query. A figure Athena does not state is left out and never answered as 0.
 */
import type {
  ActiveSessionDetails,
  DatabaseOverview,
  HealthInfo,
  OverviewMetric,
  SlowQueryStats,
} from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import type { JsonObject, Send } from "./client";
import { isPermissionRefusal } from "./errors";
import { notAthena } from "./refusals";
import { readWorkgroup, type Workgroup } from "./workgroup";

/** The statements a panel reads: one page of the history, and the most one batch takes. */
const RECENT = 50;
/** The most of a statement's text a panel shows, in UTF-16 code units. */
const MAX_TEXT = 65_536;

export interface MonitoringScope {
  readonly send: Send;
  readonly workgroup: Workgroup;
  readonly secretForms: readonly string[];
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const objectOf = (value: unknown): JsonObject => (isObject(value) ? value : {});
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");
const countOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/** The workgroup as it is now, which the session then goes by; a key that may not read it is a key Athena knows. */
async function current({ send, workgroup, secretForms }: MonitoringScope): Promise<Workgroup> {
  workgroup.settings = await readWorkgroup(send, workgroup.name, secretForms);
  return workgroup;
}

export async function readHealth(scope: MonitoringScope): Promise<HealthInfo> {
  const started = performance.now();
  const { name, settings } = await current(scope);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description:
      settings === undefined ? `This key may not read the workgroup ${name}` : `The workgroup ${name} is enabled`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** What Athena says of the workgroup's last statements, the newest first. */
async function recent({ send, workgroup }: MonitoringScope): Promise<readonly JsonObject[]> {
  const { body } = await send({
    operation: "ListQueryExecutions",
    body: { WorkGroup: workgroup.name, MaxResults: RECENT },
  });
  const { QueryExecutionIds: ids = [] } = body;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) throw notAthena();
  if (ids.length === 0) return [];
  const { body: described } = await send({
    operation: "BatchGetQueryExecution",
    body: { QueryExecutionIds: ids.slice(0, RECENT) },
  });
  const { QueryExecutions: executions = [] } = described;
  if (!Array.isArray(executions) || !executions.every(isObject)) throw notAthena();
  return executions;
}

const stateOf = ({ Status }: JsonObject): string => textOf(objectOf(Status).State);

export async function readOverview(scope: MonitoringScope): Promise<DatabaseOverview> {
  const { name, settings } = await current(scope);
  const metrics: OverviewMetric[] = [{ id: "workgroup", label: "Workgroup", value: name }];
  if (settings !== undefined) {
    const { scanLimit } = settings;
    const value = scanLimit === undefined ? "None" : formatBytes(scanLimit);
    metrics.push({ id: "scan-limit", label: "Scan limit per statement", value });
  }
  const states = await recent(scope).then(
    (executions) => executions.map(stateOf),
    (error: unknown) => {
      if (!isPermissionRefusal(error)) throw error;
      return undefined;
    },
  );
  for (const [state, id, label] of [
    ["RUNNING", "running", "Running"],
    ["QUEUED", "queued", "Queued"],
  ] as const) {
    if (states === undefined) continue;
    const value = states.filter((each) => each === state).length;
    metrics.push({ id, label, value, detail: `among the last ${RECENT} statements` });
  }
  return {
    version: settings?.engine ?? "N/A",
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: 0,
    indexCount: 0,
    metrics,
  };
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(2)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(2)}m`;
  return `${(ms / 3_600_000).toFixed(2)}h`;
}

/** The latest time a date can hold, in milliseconds. */
const MAX_TIME = 8.64e15;

export async function readActiveSessions(scope: MonitoringScope, limit = RECENT): Promise<ActiveSessionDetails[]> {
  const now = Date.now();
  return (await recent(scope))
    .filter((execution) => ["RUNNING", "QUEUED"].includes(stateOf(execution)))
    .slice(0, limit)
    .map((execution) => {
      const { QueryExecutionId, Query, QueryExecutionContext, Status } = execution;
      const state = stateOf(execution);
      const seconds = countOf(objectOf(Status).SubmissionDateTime);
      const started = seconds === undefined || seconds * 1_000 > MAX_TIME ? undefined : seconds * 1_000;
      // This machine's clock may be behind Athena's.
      const durationMs = started === undefined ? 0 : Math.max(0, Math.round(now - started));
      return {
        pid: textOf(QueryExecutionId),
        user: "N/A",
        database: textOf(objectOf(QueryExecutionContext).Database),
        state,
        activity: state === "RUNNING" ? "active" : "waiting",
        query: textOf(Query).slice(0, MAX_TEXT),
        ...(started === undefined ? {} : { queryStart: new Date(started) }),
        duration: started === undefined ? "N/A" : formatDuration(durationMs),
        durationMs,
      };
    });
}

/** The slowest first of the last statements that ended, each of which ran once. */
export async function readSlowQueries(scope: MonitoringScope, limit = RECENT): Promise<SlowQueryStats[]> {
  return (await recent(scope))
    .flatMap((execution): SlowQueryStats[] => {
      const { QueryExecutionId, Query, Statistics } = execution;
      const took = countOf(objectOf(Statistics).TotalExecutionTimeInMillis);
      if (took === undefined || !["SUCCEEDED", "FAILED", "CANCELLED"].includes(stateOf(execution))) return [];
      const query = textOf(Query).slice(0, MAX_TEXT);
      return [{ queryId: textOf(QueryExecutionId), query, calls: 1, totalTime: took, avgTime: took, rows: 0 }];
    })
    .sort((left, right) => right.totalTime - left.totalTime)
    .slice(0, limit);
}
