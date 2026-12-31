/** Health, the overview and the sizes of the tables. What the server says of its process is for a super user alone. */
import type { DatabaseOverview, HealthInfo, OverviewMetric, TableStats } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { figureOf, memberAt, textOf } from "./answer";
import type { Send } from "./client";
import { databasesIn, indexesOf, readTree } from "./objects";
import { type ServerFacts, shownVersion } from "./opening";
import { rowsIn } from "./rows";
import { HEALTH } from "./texts";

export async function readHealth(send: Send, facts: ServerFacts): Promise<HealthInfo> {
  const started = performance.now();
  rowsIn(await send({ ask: "sql", statement: HEALTH, writes: false }));
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `Harper ${shownVersion(facts)}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

const UNITS = [
  ["d", 86_400],
  ["h", 3_600],
  ["m", 60],
  ["s", 1],
] as const;

/** A duration in its two largest units. */
function formatDuration(seconds: number): string {
  let left = Math.floor(seconds);
  const parts = UNITS.map(([unit, size]) => {
    const count = Math.floor(left / size);
    left -= count * size;
    return [count, unit] as const;
  });
  const from = parts.findIndex(([count]) => count > 0);
  if (from === -1) return "0s";
  return parts
    .slice(from, from + 2)
    .map(([count, unit]) => `${count}${unit}`)
    .join(" ");
}

export async function readOverview(send: Send, facts: ServerFacts): Promise<DatabaseOverview> {
  const [databases, system] = await Promise.all([
    readTree(send),
    facts.superUser ? send({ ask: "system" }) : undefined,
  ]);
  const tables = databases.flatMap((database) => database.tables);
  const metrics: OverviewMetric[] = [{ id: "databases", label: "Databases", value: databases.length }];
  const memory = figureOf(memberAt(system, "memory", "rss"));
  if (memory !== undefined) metrics.push({ id: "memory", label: "Memory of the server", value: memory, unit: "bytes" });
  const node = textOf(memberAt(system, "system", "node_version"));
  if (node !== undefined && /^[\w.+-]{1,40}$/.test(node)) metrics.push({ id: "node", label: "Node.js", value: node });
  const uptime = memberAt(system, "time", "process_uptime");
  return {
    version: shownVersion(facts),
    uptime: typeof uptime === "number" && uptime >= 0 ? formatDuration(uptime) : "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: tables.length,
    indexCount: tables.reduce((sum, [, table]) => sum + indexesOf(table), 0),
    metrics,
  };
}

const MAX_TABLES = 500;

/** The largest tables. A count of rows the server only estimates is left to stand as the estimate it gives. */
export async function readTables(send: Send): Promise<readonly TableStats[]> {
  return databasesIn(await send({ ask: "describeAllCounted" }))
    .flatMap(({ name: schemaName, tables }) =>
      tables.map(([tableName, table]) => {
        const [size, rowCount] = [figureOf(memberAt(table, "table_size")), figureOf(memberAt(table, "record_count"))];
        return {
          schemaName,
          tableName,
          ...(rowCount === undefined ? {} : { rowCount }),
          totalSizeBytes: size ?? 0,
          totalSize: size === undefined ? "N/A" : formatBytes(size),
        };
      }),
    )
    .toSorted(
      (left, right) => right.totalSizeBytes - left.totalSizeBytes || (right.rowCount ?? 0) - (left.rowCount ?? 0),
    )
    .slice(0, MAX_TABLES);
}
