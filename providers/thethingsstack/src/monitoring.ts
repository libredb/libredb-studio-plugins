/**
 * Health and the overview. Health asks the server who the key is, the one request every key may send. The overview
 * counts what the key can list; it states no version, because no route a read key may use answers one.
 */
import type { DatabaseOverview, HealthInfo, OverviewMetric } from "@libredb/provider-sdk/calls";
import type { EntityKind } from "./auth-info";
import { AbsentRecordError, ThethingsstackError } from "./errors";
import { treeList } from "./objects";
import { type ServerList, readWindow } from "./paging";
import { isConnected } from "./rows";
import type { Surface } from "./surface";

const OWNER: Readonly<Record<EntityKind, string>> = {
  application: "an application",
  gateway: "a gateway",
  organization: "an organization",
  user: "a user",
};

export async function readHealth(surface: Surface): Promise<HealthInfo> {
  const started = performance.now();
  const { entity } = await surface.client.authInfo(surface.bounds());
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: `API key of ${OWNER[entity.kind]}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

/** A figure, or none where the key may not read it: a figure left out is not drawn as 0. */
async function readable(figure: Promise<OverviewMetric | undefined>): Promise<OverviewMetric | undefined> {
  try {
    return await figure;
  } catch (error) {
    if (error instanceof ThethingsstackError && error.kind === "permission") return undefined;
    throw error;
  }
}

async function count(surface: Surface, id: string, label: string, list: ServerList) {
  const { total } = await readWindow(surface, list, 0, 1);
  return total === null ? undefined : { id, label, value: total };
}

async function connected(surface: Surface, gateway: string): Promise<OverviewMetric> {
  const figure = { id: "connected", label: "Connected" };
  try {
    const { body } = await surface.client.read("gatewayConnection", { gateway }, surface.bounds());
    return { ...figure, value: isConnected(body) ? "Yes" : "No" };
  } catch (error) {
    if (error instanceof AbsentRecordError) return { ...figure, value: "No" };
    throw error;
  }
}

export async function readOverview(surface: Surface): Promise<DatabaseOverview> {
  const { entity } = surface.key;
  const figures =
    entity.kind === "application"
      ? [count(surface, "devices", "End devices", treeList("devices", entity.id))]
      : entity.kind === "gateway"
        ? [connected(surface, entity.id)]
        : [
            count(surface, "applications", "Applications", treeList("applications")),
            count(surface, "gateways", "Gateways", treeList("gateways")),
          ];
  const metrics = (await Promise.all(figures.map(readable))).filter((figure) => figure !== undefined);
  return {
    version: "N/A",
    uptime: "N/A",
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: 0,
    indexCount: 0,
    metrics,
  };
}
