/**
 * Health and the overview. ChirpStack has no size, no cache and no sessions to report, and a tenant's key may not read
 * its version, so none is shown: the overview is the devices and gateways of the tenant by state, or the number of
 * tenants where the connection names none.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric } from "@libredb/provider-sdk/calls";
import type { Reads } from "./reads";

/** One read any key of the connection may make; its answer is the health. */
export async function readHealth(reads: Reads, tenant: string | undefined): Promise<HealthInfo> {
  if (tenant === undefined) await reads.call("TenantService.List", { limit: 0 });
  else await reads.call("TenantService.Get", { id: tenant });
  return { databaseSize: "N/A", cacheHitRatio: "N/A", slowQueries: [], activeSessions: [] };
}

const count = (id: string, label: string, value: number): OverviewMetric => ({ id, label, value, unit: "count" });

async function metricsOf(reads: Reads, tenant: string | undefined): Promise<OverviewMetric[]> {
  if (tenant === undefined)
    return [count("tenants", "Tenants", (await reads.call("TenantService.List", { limit: 0 })).total_count)];
  const devices = await reads.call("InternalService.GetDevicesSummary", { tenant_id: tenant });
  const gateways = await reads.call("InternalService.GetGatewaysSummary", { tenant_id: tenant });
  return [
    count("devices-active", "Active devices", devices.active_count),
    count("devices-inactive", "Inactive devices", devices.inactive_count),
    count("devices-never-seen", "Devices never seen", devices.never_seen_count),
    count("gateways-online", "Gateways online", gateways.online_count),
    count("gateways-offline", "Gateways offline", gateways.offline_count),
    count("gateways-never-seen", "Gateways never seen", gateways.never_seen_count),
  ];
}

export async function readOverview(reads: Reads, tenant: string | undefined): Promise<DatabaseOverview> {
  return {
    version: "N/A",
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: 0,
    indexCount: 0,
    metrics: await metricsOf(reads, tenant),
  };
}
