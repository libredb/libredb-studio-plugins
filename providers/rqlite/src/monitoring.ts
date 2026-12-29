/**
 * Health, the overview and the sizes of the tables. What the node says of itself needs a right of its own and has
 * another form in each version, so a figure that is refused or missing is left out.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric, TableStats } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { ask, askOne, figureIn, figureOf, isObject, memberAt, textOf } from "./answer";
import type { Send } from "./client";
import { notRqlite, whereAnswered } from "./errors";
import { countObjects } from "./objects";
import type { ServerFacts } from "./opening";

export async function readHealth(send: Send, { version }: ServerFacts): Promise<HealthInfo> {
  const started = performance.now();
  await askOne(send, "SELECT 1", "1");
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `rqlite ${version}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

const SIZE = "SELECT (SELECT page_count FROM pragma_page_count) * (SELECT page_size FROM pragma_page_size) AS bytes";
const MAX_TABLES = 500;
const TABLES = String.raw`SELECT s.tbl_name AS name, sum(CASE s.type WHEN 'table' THEN d.bytes ELSE 0 END) AS table_bytes, sum(CASE s.type WHEN 'index' THEN d.bytes ELSE 0 END) AS index_bytes FROM (SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name) AS d JOIN sqlite_schema AS s ON s.name = d.name WHERE s.tbl_name NOT LIKE 'sqlite\_%' ESCAPE '\' AND s.tbl_name IN (SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table') GROUP BY s.tbl_name ORDER BY sum(d.bytes) DESC, s.tbl_name LIMIT ${MAX_TABLES}`;

/** What the node says of itself, or undefined where the user may not ask. */
export async function readStatus(send: Send): Promise<unknown> {
  const answer = await whereAnswered(send({ route: "status" }));
  if (answer !== undefined && !isObject(memberAt(answer.body, "store"))) throw notRqlite();
  return answer?.body;
}

export interface Reach {
  readonly nodes: number;
  readonly reachable: number;
}

/** How many nodes the cluster has and how many of them answer this one, where the user may ask. */
export async function readReach(send: Send): Promise<Reach | undefined> {
  const answer = await whereAnswered(send({ route: "nodes" }));
  if (answer === undefined) return undefined;
  const nodes = memberAt(answer.body, "nodes");
  const isOne = (node: unknown): boolean => typeof memberAt(node, "reachable") === "boolean";
  if (!Array.isArray(nodes) || nodes.length === 0 || !nodes.every(isOne)) throw notRqlite();
  return { nodes: nodes.length, reachable: nodes.filter((node) => memberAt(node, "reachable") === true).length };
}

const UNITS = [
  ["d", 86_400],
  ["h", 3_600],
  ["m", 60],
  ["s", 1],
] as const;

/** A duration in its two largest units. */
function formatDuration(ms: number): string {
  let left = Math.floor(ms / 1_000);
  const parts = UNITS.map(([unit, seconds]) => {
    const count = Math.floor(left / seconds);
    left -= count * seconds;
    return [count, unit] as const;
  });
  const from = parts.findIndex(([count]) => count > 0);
  if (from === -1) return "0s";
  return parts
    .slice(from, from + 2)
    .map(([count, unit]) => `${count}${unit}`)
    .join(" ");
}

function timeAt(status: unknown, name: string): Date | undefined {
  const time = new Date(textOf(memberAt(status, "node", name)) ?? "");
  return Number.isNaN(time.getTime()) ? undefined : time;
}

/** The leader's own name. A node that was given none is called by its address, which is not shown. */
function leaderIn(status: unknown): string | undefined {
  const id = textOf(memberAt(status, "store", "leader", "node_id"));
  return id === undefined || !/^[\w-]{1,100}$/.test(id) ? undefined : id;
}

export async function readOverview(send: Send, { version, sqliteVersion }: ServerFacts): Promise<DatabaseOverview> {
  const [counts, size, keys, status, reach] = await Promise.all([
    countObjects(send),
    askOne(send, SIZE, "bytes"),
    askOne(send, "PRAGMA foreign_keys", "foreign_keys"),
    readStatus(send),
    readReach(send),
  ]);
  const metrics: OverviewMetric[] = [];
  const metric = (
    id: string,
    label: string,
    value: string | number | undefined,
    more: Partial<OverviewMetric> = {},
  ) => {
    if (value !== undefined) metrics.push({ id, label, value, ...more });
  };
  metric("sqlite-version", "SQLite", sqliteVersion);
  metric("foreign-keys", "Foreign keys", figureIn(keys.foreign_keys) === 0 ? "not checked" : "checked");
  const role = textOf(memberAt(status, "store", "raft", "state"));
  metric("role", "Role of this node", role !== undefined && /^[A-Za-z]{1,20}$/.test(role) ? role : undefined);
  metric("leader", "Leader", leaderIn(status));
  if (reach !== undefined) {
    const { nodes, reachable } = reach;
    metric("nodes", "Nodes that answer", `${reachable} of ${nodes}`, reachable < nodes ? { status: "warning" } : {});
  }
  metric("applied-index", "Applied index", figureOf(memberAt(status, "store", "raft", "applied_index")));
  metric("files", "Files of this node", figureOf(memberAt(status, "store", "dir_size")), { unit: "bytes" });
  const [started, now] = [timeAt(status, "start_time"), timeAt(status, "current_time")];
  const bytes = figureOf(size.bytes);
  const countOf = (kind: "table" | "index"): number => ("count" in counts[kind] ? counts[kind].count : 0);
  return {
    version,
    uptime: started === undefined || now === undefined ? "N/A" : formatDuration(now.getTime() - started.getTime()),
    ...(started === undefined ? {} : { startTime: started }),
    maxConnections: 0,
    ...(bytes === undefined ? { databaseSize: "N/A" } : { databaseSize: formatBytes(bytes), databaseSizeBytes: bytes }),
    tableCount: countOf("table"),
    indexCount: countOf("index"),
    metrics,
  };
}

/**
 * The largest tables with the bytes of their pages, without the ones a virtual table keeps for itself. No number of
 * rows: counting them would read every table once more.
 */
export async function readTables(send: Send): Promise<readonly TableStats[]> {
  return (await ask(send, TABLES, "name", "table_bytes", "index_bytes")).map(
    ({ name, table_bytes: table, index_bytes: index }) => {
      const [tableSizeBytes, indexSizeBytes] = [figureIn(table), figureIn(index)];
      const totalSizeBytes = tableSizeBytes + indexSizeBytes;
      return {
        schemaName: "",
        tableName: String(name),
        tableSizeBytes,
        tableSize: formatBytes(tableSizeBytes),
        indexSizeBytes,
        indexSize: formatBytes(indexSizeBytes),
        totalSizeBytes,
        totalSize: formatBytes(totalSizeBytes),
      };
    },
  );
}
