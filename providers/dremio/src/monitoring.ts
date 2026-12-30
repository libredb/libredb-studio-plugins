/** Health and the overview, from the catalog and the server's word on itself. Neither runs a statement. */
import type { DatabaseOverview, HealthInfo, OverviewMetric } from "@libredb/provider-sdk/calls";
import { readTop, type TreeScope } from "./objects";
import type { ServerInfo } from "./opening";

export async function readHealth(scope: TreeScope, version: string | undefined): Promise<HealthInfo> {
  const started = performance.now();
  await readTop(scope);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: version === undefined ? "Dremio" : `Dremio ${version}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

export async function readOverview(scope: TreeScope, info: Promise<ServerInfo>): Promise<DatabaseOverview> {
  const [entries, { version, clusterType }] = await Promise.all([readTop(scope), info]);
  const countOf = (type: string): number => entries.filter(({ containerType }) => containerType === type).length;
  const metrics: OverviewMetric[] = [
    { id: "spaces", label: "Spaces", value: countOf("SPACE") },
    { id: "sources", label: "Sources", value: countOf("SOURCE") },
    ...(clusterType === undefined ? [] : [{ id: "cluster", label: "Cluster", value: clusterType }]),
  ];
  return {
    version: version === undefined ? "not stated" : `Dremio ${version}`,
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: 0,
    indexCount: 0,
    metrics,
  };
}
