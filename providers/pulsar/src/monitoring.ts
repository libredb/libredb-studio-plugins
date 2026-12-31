/** The open's question to the server, health, and the overview, none of which opens a topic. */
import type { DatabaseOverview, HealthInfo } from "@libredb/provider-sdk/calls";
import { memberOf } from "./answer";
import type { Reader } from "./client";
import { notPulsar, permitted } from "./errors";

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}[\w.+-]{0,40}$/;
const BROKER = /^[\w.:[\]-]{1,128}$/;
const NOT_REPORTED = "not reported";

async function requireReady(reader: Reader): Promise<void> {
  if ((await reader.read({ name: "ready" })) !== "ok") throw notPulsar();
}

/** The server's version, or undefined where it is not one or not for this user. */
async function readVersion(reader: Reader): Promise<string | undefined> {
  const version = await permitted(reader.read({ name: "version" }));
  return typeof version === "string" && VERSION.test(version) ? version : undefined;
}

/** Asks whether the server is a Pulsar that takes this sign-in, and answers its version where the user may know it. */
export async function openServer(reader: Reader): Promise<string | undefined> {
  await requireReady(reader);
  return readVersion(reader);
}

export async function readHealth(reader: Reader, version: string | undefined): Promise<HealthInfo> {
  const started = performance.now();
  await requireReady(reader);
  return {
    databaseSize: NOT_REPORTED,
    cacheHitRatio: NOT_REPORTED,
    slowQueries: [],
    activeSessions: [],
    description: version === undefined ? "Apache Pulsar" : `Apache Pulsar ${version}`,
    roundTripMs: Math.round(performance.now() - started),
  };
}

type Metric = NonNullable<DatabaseOverview["metrics"]>[number];

/** What the server tells of itself, for a superuser. A figure that is refused is left out. */
export async function readOverview(reader: Reader): Promise<DatabaseOverview> {
  const [version, clusters, tenants, brokers, leader] = await Promise.all([
    readVersion(reader),
    ...(["clusters", "tenants", "brokers", "leader"] as const).map((name) => permitted(reader.read({ name }))),
  ]);
  const metrics: Metric[] = [];
  for (const [id, label, list] of [
    ["clusters", "Clusters", clusters],
    ["tenants", "Tenants", tenants],
    ["brokers", "Brokers", brokers],
  ] as const) {
    if (Array.isArray(list)) metrics.push({ id, label, value: list.length });
  }
  const broker = memberOf(leader, "brokerId");
  if (typeof broker === "string" && BROKER.test(broker)) {
    metrics.push({ id: "leader", label: "Leading broker", value: broker });
  }
  return {
    version: version ?? "not shown to this user",
    uptime: NOT_REPORTED,
    maxConnections: 0,
    databaseSize: NOT_REPORTED,
    tableCount: 0,
    indexCount: 0,
    metrics,
  };
}
