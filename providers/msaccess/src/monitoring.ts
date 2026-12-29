/** What the file says of itself in numbers. Health opens the file and reads its first bytes, and starts no reader. */
import type { CallContext, DatabaseOverview, HealthInfo } from "@libredb/provider-sdk/calls";
import { formatBytes } from "@libredb/provider-sdk/values";
import { withAccessFile } from "./files";
import type { Readers } from "./readers";

const factsOf = (path: string): { readonly version: string; readonly bytes: number } =>
  withAccessFile(path, ({ version, bytes }) => ({ version, bytes }));

export function readHealth(path: string): HealthInfo {
  const started = performance.now();
  const { version, bytes } = factsOf(path);
  return {
    databaseSize: formatBytes(bytes),
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: version,
    roundTripMs: Math.round(performance.now() - started),
  };
}

export async function readOverview(readers: Readers, ctx: CallContext, path: string): Promise<DatabaseOverview> {
  const { version, bytes } = factsOf(path);
  const { tables, linked } = await readers.look(ctx, { op: "open" });
  return {
    version,
    uptime: "-",
    maxConnections: 0,
    databaseSize: formatBytes(bytes),
    databaseSizeBytes: bytes,
    tableCount: tables,
    indexCount: 0,
    metrics: [{ id: "linked-tables", label: "Linked tables", value: linked }],
  };
}
