/**
 * Health and the overview, from the server's own answers. A figure this token may not read, that cannot be shown or
 * that the server does not state is left out and never answered as 0.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric } from "@libredb/provider-sdk/calls";
import { checksIn, leaderIn, serversStateIn, servicesIn, textsIn, usageIn } from "./answers";
import type { Client, Send } from "./client";
import { ConsulError, isOfOneAnswer, isPermissionRefusal } from "./errors";
import type { ConsulRequest } from "./requests";

export const NO_LEADER = "The datacenter has no leader now, so it answers only reads with -stale.";

export async function readHealth(send: Send, version: string | undefined): Promise<HealthInfo> {
  const started = performance.now();
  const leader = leaderIn((await send({ name: "leader" })).body);
  const roundTripMs = Math.round(performance.now() - started);
  if (leader === "") throw new ConsulError("database", NO_LEADER);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: version === undefined ? "Consul" : `Consul ${version}`,
    roundTripMs,
  };
}

/** What a request answers, as `read` takes it, or undefined where that one answer cannot be had. */
async function figure<Read>(
  send: Send,
  request: ConsulRequest,
  read: (body: unknown) => Read,
): Promise<Read | undefined> {
  try {
    return read((await send(request)).body);
  } catch (error) {
    if (!isOfOneAnswer(error)) throw error;
    return undefined;
  }
}

export interface OverviewInput {
  readonly version: string | undefined;
  /** The datacenter of the connection, or undefined for the agent's own. */
  readonly datacenter: string | undefined;
  readonly shows: Client["shows"];
}

export async function readOverview(
  send: Send,
  { version, datacenter, shows }: OverviewInput,
): Promise<DatabaseOverview> {
  // Asked for first: without a leader the servers' state is answered only after many seconds, and as a failure.
  const leader = await figure(send, { name: "leader" }, leaderIn);
  const hasLeader = leader !== undefined && leader !== "";
  const usage = async () => {
    if (!hasLeader) return undefined;
    const of = await figure(send, { name: "usage" }, usageIn);
    return of === undefined || (datacenter !== undefined && of.datacenter !== datacenter) ? undefined : of;
  };
  const services = send({ name: "services", stale: true }).then(
    ({ body }) => servicesIn(body).length,
    (error: unknown) => {
      if (!isOfOneAnswer(error)) throw error;
      return error;
    },
  );
  const [servers, count, used, critical, state] = await Promise.all([
    figure(send, { name: "peers" }, (body) => textsIn(body).length),
    services,
    usage(),
    figure(send, { name: "healthState", state: "critical", stale: true }, (body) => checksIn(body).length),
    hasLeader ? figure(send, { name: "autopilot" }, serversStateIn) : undefined,
  ]);
  // Each was refused, and this one says why.
  if (leader === undefined && critical === undefined && isPermissionRefusal(count)) throw count;
  const metrics: OverviewMetric[] = [];
  const metric = (id: string, label: string, value: number | string | undefined): void => {
    if (value !== undefined) metrics.push({ id, label, value });
  };
  metric("leader", "Leader", leader === "" ? "none" : leader === undefined ? undefined : shows(leader).slice(0, 200));
  metric("servers", "Servers", servers);
  metric("nodes", "Nodes", used?.nodes);
  metric("instances", "Service instances", used?.instances);
  metric("critical", "Critical checks this token may read", critical);
  metric("healthy", "Servers healthy", state === undefined ? undefined : state.healthy ? "yes" : "no");
  metric("failure-tolerance", "Servers that may fail", state?.mayFail);
  return {
    version: version ?? "N/A",
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: typeof count === "number" ? count : 0,
    indexCount: 0,
    metrics,
  };
}
