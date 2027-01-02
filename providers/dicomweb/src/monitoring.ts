/** Health, which is all an archive tells in the protocol: that it answers. It states neither its name nor its version. */
import type { HealthInfo } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { askTrial } from "./opening";

export async function readHealth(send: Send): Promise<HealthInfo> {
  const started = performance.now();
  await askTrial(send);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: "DICOMweb",
    roundTripMs: Math.round(performance.now() - started),
  };
}
