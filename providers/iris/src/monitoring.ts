/** Health and the panels. A figure the catalog does not hold is left out, but for the numbers the contract wants. */
import type { ActiveSessionDetails, DatabaseOverview, HealthInfo } from "@libredb/provider-sdk/calls";
import { asCount, asText } from "./answer";
import type { Ask } from "./ask";
import type { ServerFacts } from "./opening";

const I = "INFORMATION_SCHEMA";

/** Asks for the root again, which needs no database, and times it. */
export async function readHealth(root: () => Promise<ServerFacts>): Promise<HealthInfo> {
  const started = performance.now();
  const { version } = await root();
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `InterSystems IRIS ${version}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

export async function readOverview(ask: Ask, { version }: ServerFacts, namespace: string): Promise<DatabaseOverview> {
  const rows = await ask(
    `SELECT TABLE_TYPE, COUNT(*) AS n FROM ${I}.TABLES WHERE TABLE_TYPE NOT IN ('SYSTEM TABLE', 'SYSTEM VIEW') GROUP BY TABLE_TYPE`,
    [],
    100,
  );
  const countOf = (isView: boolean): number =>
    rows.reduce((sum, [type, n]) => sum + ((asText(type) === "VIEW") === isView ? (asCount(n) ?? 0) : 0), 0);
  return {
    version,
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: countOf(false),
    indexCount: 0,
    metrics: [
      { id: "namespace", label: "Namespace", value: namespace },
      { id: "tables", label: "Tables", value: countOf(false) },
      { id: "views", label: "Views", value: countOf(true) },
    ],
  };
}

const MAX_SESSIONS = 500;

/**
 * The statements that run now, the longest first, each by the name the server keeps it under. The panel needs no more
 * of a statement than that, so nothing more is asked for.
 */
export async function readSessions(
  ask: Ask,
  namespace: string,
  limit: number,
): Promise<readonly ActiveSessionDetails[]> {
  const most = Math.min(limit, MAX_SESSIONS);
  const rows = await ask(
    `SELECT ProcessID, UserName, Status, ExecutionDuration || '' AS s, CachedQuery FROM ${I}.CURRENT_STATEMENTS ORDER BY ExecutionDuration DESC`,
    [],
    Math.max(1, most),
  );
  return rows.slice(0, most).map((row) => {
    const [pid = "", user = "", state = "", seconds, query = ""] = row.map(asText);
    const durationMs = Math.max(0, Math.round((Number(seconds) || 0) * 1_000));
    return {
      pid,
      user,
      database: namespace,
      state,
      activity: "active",
      query,
      duration: `${(durationMs / 1_000).toFixed(2)}s`,
      durationMs,
      terminable: false,
    };
  });
}
