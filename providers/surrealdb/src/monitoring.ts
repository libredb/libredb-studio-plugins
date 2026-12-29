/** Health and the overview, from what the server's INFO statements say of it. */
import type { DatabaseOverview, HealthInfo, OverviewMetric } from "@libredb/provider-sdk/calls";
import { ask, listOf, memberOf } from "./ask";
import { isRefusal } from "./errors";
import type { Send } from "./grpc-client";
import type { Scope } from "./names";
import { proveSignIn } from "./opening";

export async function readHealth(send: Send, version: string): Promise<HealthInfo> {
  const started = performance.now();
  await proveSignIn(send);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `SurrealDB ${version}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

const TABLES = "RETURN (INFO FOR DB STRUCTURE).tables.len()";

/** The answer, or nothing where the server read the statement and refused it. */
async function whereAnswered(answer: Promise<unknown>): Promise<unknown> {
  try {
    return await answer;
  } catch (error) {
    if (isRefusal(error)) return undefined;
    throw error;
  }
}

const figureOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export async function readOverview(send: Send, version: string, scope: Scope): Promise<DatabaseOverview> {
  const root = await whereAnswered(ask(send, "INFO FOR ROOT STRUCTURE", {}));
  const tables = scope.database === undefined ? undefined : await whereAnswered(ask(send, TABLES, scope));
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | undefined, unit?: OverviewMetric["unit"]): void => {
    if (value !== undefined) metrics.push({ id, label, value, ...(unit === undefined ? {} : { unit }) });
  };
  if (root === undefined) metrics.push({ id: "server", label: "Server", value: "Only a root user may read it." });
  else {
    const system = memberOf(root, "system");
    metric("namespaces", "Namespaces", listOf(root, "namespaces").length);
    metric("nodes", "Nodes", listOf(root, "nodes").length);
    metric("users", "Root users", listOf(root, "users").length);
    metric("memory-used", "Memory of the server", figureOf(memberOf(system, "memory_usage")), "bytes");
    metric("memory-allocated", "Memory allocated", figureOf(memberOf(system, "memory_allocated")), "bytes");
    metric("cpu", "CPU use", figureOf(memberOf(system, "cpu_usage")));
    metric("load", "Load, one minute", figureOf(listOf(system, "load_average")[0]));
  }
  return {
    version,
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: figureOf(tables) ?? 0,
    indexCount: 0,
    metrics,
  };
}
