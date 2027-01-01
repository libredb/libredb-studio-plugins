/** Health, which is all a server states of itself in the standard's interface: that it answers, and what it is. */
import type { HealthInfo } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { askCount, type Opened } from "./opening";

export async function readHealth(send: Send, { tried, description }: Opened): Promise<HealthInfo> {
  const started = performance.now();
  await askCount(send, tried);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: description.version,
    roundTripMs: Math.round(performance.now() - started),
  };
}
