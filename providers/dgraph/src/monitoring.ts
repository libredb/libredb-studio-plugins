/**
 * Health and the two panels the server's own answers fill. A figure this user may not read, or the server does not
 * state, is left out and never answered as 0.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric, TableStats } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { isObject, memberOf } from "./answer";
import { DgraphError, notDgraph, permitted } from "./errors";
import { shownName } from "./names";
import { askTrial, type Read, readSchema } from "./schema";

const PANEL_TABLES = 100;

/** Reads what is no query within the time of its call. */
export type Ask = (route: "health" | "state" | "metrics") => Promise<unknown>;

export interface Reads {
  readonly read: Read;
  readonly ask: Ask;
  /** A text of the server as a sentence may repeat it. */
  readonly filtered: (text: string) => string;
}

interface Server {
  readonly version?: string;
  /** In seconds. */
  readonly uptime?: number;
}

/** What the server says of itself, without what it does not tell this user. */
export async function readServer({ ask, filtered }: Pick<Reads, "ask" | "filtered">): Promise<Server> {
  const body = await permitted(ask("health"));
  const said: unknown = Array.isArray(body) ? body[0] : undefined;
  const [version, uptime] = [memberOf(said, "version"), memberOf(said, "uptime")];
  return {
    ...(typeof version === "string" && version !== "" ? { version: shownName(filtered(version)) } : {}),
    ...(typeof uptime === "number" && uptime >= 0 ? { uptime } : {}),
  };
}

export async function readHealth({ read, ask, filtered }: Reads): Promise<HealthInfo> {
  const started = performance.now();
  await askTrial(read);
  const roundTripMs = Math.round(performance.now() - started);
  const { version } = await readServer({ ask, filtered });
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: version === undefined ? "Dgraph" : `Dgraph ${version}`,
    roundTripMs,
  };
}

/** A time in its two largest parts. */
function durationOf(seconds: number): string {
  const parts = [
    [Math.floor(seconds / 86_400), "d"],
    [Math.floor(seconds / 3_600) % 24, "h"],
    [Math.floor(seconds / 60) % 60, "m"],
    [Math.floor(seconds) % 60, "s"],
  ] as const;
  const first = parts.findIndex(([count]) => count > 0);
  return (first === -1 ? parts.slice(3) : parts.slice(first, first + 2))
    .map(([count, unit]) => `${count}${unit}`)
    .join(" ");
}

/** The figure a line of the metrics states. */
function measured(metrics: unknown, line: RegExp): number | undefined {
  const [, figure] = (typeof metrics === "string" ? line.exec(metrics) : null) ?? [];
  const value = Number(figure);
  return figure === undefined || !Number.isFinite(value) ? undefined : value;
}

/** The figures of the process, and those of the disk its data is on. */
const FIGURES = Object.freeze({
  memory: /^dgraph_memory_inuse_bytes(?:\{[^}\n]*\})? (\S+)$/m,
  pending: /^dgraph_pending_queries_total(?:\{[^}\n]*\})? (\S+)$/m,
  free: /^dgraph_disk_free_bytes\{dir="postings_fs"\} (\S+)$/m,
  disk: /^dgraph_disk_total_bytes\{dir="postings_fs"\} (\S+)$/m,
});

export async function readOverview({ read, ask, filtered }: Reads): Promise<DatabaseOverview> {
  // Before the others, since the schema is a query too and would be among those at work.
  const figures = await permitted(ask("metrics"));
  const [server, { types, predicates }] = await Promise.all([readServer({ ask, filtered }), readSchema(read)]);
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | undefined, more: Partial<OverviewMetric> = {}): void => {
    if (value !== undefined) metrics.push({ id, label, value, ...more });
  };
  const total = measured(figures, FIGURES.disk);
  metric("types", "Types", types.size);
  metric("predicates", "Predicates", predicates.size);
  metric("memory", "Memory in use", measured(figures, FIGURES.memory), { unit: "bytes" });
  metric("pending", "Queries at work", measured(figures, FIGURES.pending));
  metric("disk-free", "Disk free", measured(figures, FIGURES.free), {
    unit: "bytes",
    ...(total === undefined ? {} : { detail: `of ${formatBytes(total)}` }),
  });
  return {
    version: server.version ?? "N/A",
    uptime: server.uptime === undefined ? "N/A" : durationOf(server.uptime),
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: types.size,
    indexCount: 0,
    metrics,
  };
}

const NO_GUARDIAN = "Only a guardian of the cluster may read the sizes of the predicates.";
const NO_SIZE =
  "Dgraph has measured no size yet. It does so every 5 minutes, for predicates large enough to fill a file.";

/** The bytes of each predicate on disk by the name the cluster has it under. */
function sizesIn(state: unknown): readonly (readonly [name: string, bytes: number])[] {
  const groups = memberOf(state, "groups");
  if (!isObject(groups)) throw notDgraph();
  return Object.values(groups).flatMap((group) =>
    Object.entries(memberOf(group, "tablets") ?? {}).map(([name, tablet]) => {
      const bytes = Number(memberOf(tablet, "onDiskBytes"));
      return [name, Number.isSafeInteger(bytes) ? bytes : 0] as const;
    }),
  );
}

/** The predicates that take the most room, of the namespace the connection signs in to. */
export async function readTables({ ask }: Reads, namespace: number): Promise<readonly TableStats[]> {
  const state = await permitted(ask("state"));
  if (state === undefined) throw new DgraphError("permission", NO_GUARDIAN);
  const sizes = sizesIn(state);
  // A guardian of namespace 0 is told the predicates of every namespace, each behind its number, and another one only
  // those of its own, without a number. The server's own predicates are there in both.
  const isNumbered = sizes.some(([name]) => /^\d+-dgraph\./.test(name));
  const own = `${namespace}-`;
  const named = isNumbered
    ? sizes.filter(([name]) => name.startsWith(own)).map(([name, bytes]) => [name.slice(own.length), bytes] as const)
    : sizes;
  const measuredSizes = named.filter(([, bytes]) => bytes > 0);
  if (measuredSizes.length === 0) throw new DgraphError("database", NO_SIZE);
  return measuredSizes
    .sort(([, left], [, right]) => right - left)
    .slice(0, PANEL_TABLES)
    .map(([tableName, bytes]) => ({
      schemaName: "",
      tableName,
      totalSize: formatBytes(bytes),
      totalSizeBytes: bytes,
    }));
}
