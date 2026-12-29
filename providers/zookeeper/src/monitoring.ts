/** Health, and the overview the server's own figures fill. */
import type { DatabaseOverview, HealthInfo } from "@libredb/provider-sdk/calls";
import type { Reader } from "./client";
import { hasCode, ZookeeperError } from "./errors";
import { CODES } from "./refusals";
import type { ServerState } from "./word";

/** One round trip to the root, in milliseconds, and whether this sign-in may read it. */
export async function askRoot(reader: Reader): Promise<{ readonly roundTripMs: number; readonly readable: boolean }> {
  const started = performance.now();
  const readable = await reader.read({ name: "exists", path: "/" }).then(
    () => true,
    (error: unknown) => {
      // A refusal is an answer of the server as well.
      if (hasCode(error, CODES.noAuth)) return false;
      throw error;
    },
  );
  return { roundTripMs: Math.round(performance.now() - started), readable };
}

/** What the server says of itself, or nothing where it does not answer: `srvr` can be switched off on a server. */
export async function askedState(reader: Reader): Promise<ServerState> {
  try {
    return await reader.state();
  } catch (error) {
    if (!(error instanceof ZookeeperError) || error.kind === "cancelled") throw error;
    return {};
  }
}

export async function readHealth(reader: Reader, version: string | undefined): Promise<HealthInfo> {
  const { roundTripMs } = await askRoot(reader);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: version === undefined ? "ZooKeeper" : `ZooKeeper ${version}`,
    roundTripMs,
  };
}

type Metric = NonNullable<DatabaseOverview["metrics"]>[number];

export async function readOverview(reader: Reader): Promise<DatabaseOverview> {
  const { roundTripMs } = await askRoot(reader);
  const [state, sessionMs] = [await askedState(reader), await reader.sessionTimeout()];
  const metrics: readonly (readonly [
    id: string,
    label: string,
    value: Metric["value"] | undefined,
    unit?: Metric["unit"],
  ])[] = [
    ["mode", "Mode", state.mode],
    ["latency-avg", "Average latency", state.latencyAvg, "milliseconds"],
    ["latency-max", "Longest latency", state.latencyMax, "milliseconds"],
    ["outstanding", "Requests waiting", state.outstanding],
    ["received", "Packets received", state.received],
    ["sent", "Packets sent", state.sent],
    ["zxid", "Last change (zxid)", state.zxid],
    ["session-timeout", "Session timeout", sessionMs, "milliseconds"],
    ["round-trip", "Round trip", roundTripMs, "milliseconds"],
  ];
  return {
    version: state.version ?? "unknown",
    uptime: "N/A",
    ...(state.connections === undefined ? {} : { activeConnections: state.connections }),
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: state.nodes ?? (await reader.read({ name: "count", path: "/" })),
    indexCount: 0,
    metrics: metrics.flatMap(([id, label, value, unit]) =>
      value === undefined ? [] : [{ id, label, value, ...(unit === undefined ? {} : { unit }) }],
    ),
  };
}
