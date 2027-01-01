/** Health: one small question that the catalog answers from its own list. */
import type { HealthInfo } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import type { ConnectionOptions } from "./connection-options";
import { IcebergError } from "./errors";
import { firstNames } from "./opening";
import { shownName } from "./shown";

export interface Asked extends Pick<ConnectionOptions, "warehouse" | "namespace"> {
  /** Whether the opening was let read what is asked for. */
  readonly mayList: boolean;
}

export async function readHealth(send: Send, { warehouse, namespace, mayList }: Asked): Promise<HealthInfo> {
  const started = performance.now();
  try {
    await send(firstNames(namespace));
  } catch (error) {
    // A catalog that refuses it as it did at the opening is there.
    if (mayList || !(error instanceof IcebergError) || error.kind !== "permission") throw error;
  }
  const roundTripMs = Math.round(performance.now() - started);
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description:
      warehouse === undefined ? "Iceberg REST catalog" : `Iceberg REST catalog, warehouse ${shownName(warehouse)}`,
    roundTripMs,
  };
}
