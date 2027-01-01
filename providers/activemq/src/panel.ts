/** The overview of a broker. A figure the broker does not tell is left out. */
import type { DatabaseOverview, OverviewMetric } from "@libredb/provider-sdk/calls";
import { countOf } from "./values";

/** `seconds` as days, hours and minutes. */
export function inWords(seconds: number): string {
  const [days, hours, minutes] = [
    Math.floor(seconds / 86_400),
    Math.floor(seconds / 3_600) % 24,
    Math.floor(seconds / 60) % 60,
  ];
  return [...(days === 0 ? [] : [`${days}d`]), ...(days + hours === 0 ? [] : [`${hours}h`]), `${minutes}m`].join(" ");
}

/** A metric of a figure of the broker, or none where the broker did not tell it. */
export function metric(
  id: string,
  label: string,
  value: unknown,
  more: Pick<OverviewMetric, "unit" | "status" | "detail"> = {},
): readonly OverviewMetric[] {
  return typeof value === "number" && Number.isFinite(value) ? [{ id, label, value, ...more }] : [];
}

/** A share from 0 to 100 with one digit behind the point. */
export const percent = (share: number): number => Math.round(share * 1_000) / 10;

const MIB = 1_048_576;
/** An amount of bytes in MiB, as a detail says it. */
export const mib = (bytes: number): string => `${Math.round(bytes / MIB).toLocaleString("en-US")} MiB`;

export function overviewOf(
  version: string,
  uptimeMillis: unknown,
  queues: number,
  connections: unknown,
  metrics: readonly (readonly OverviewMetric[])[],
): DatabaseOverview {
  return {
    version,
    uptime: typeof uptimeMillis === "number" ? inWords(Math.floor(uptimeMillis / 1_000)) : "N/A",
    activeConnections: countOf(connections),
    maxConnections: 0,
    databaseSize: "N/A",
    tableCount: queues,
    indexCount: 0,
    metrics: metrics.flat(),
  };
}
