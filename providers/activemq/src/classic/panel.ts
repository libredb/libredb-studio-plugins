/** The overview of a broker of ActiveMQ Classic, from one reading of its figures and its queues. */
import type { DatabaseOverview } from "@libredb/provider-sdk/calls";
import { objectOf } from "../answer";
import { valueOf } from "../client";
import { metric, mib, overviewOf } from "../panel";
import { askClassic } from "../requests";
import type { Bridge } from "../table";
import { beansOf } from "./lists";

const share = (most: unknown) => ({
  unit: "percent" as const,
  ...(typeof most === "number" && most > 0 ? { detail: `Of ${mib(most)}.` } : {}),
});

export async function classicOverview({ broker, ask }: Bridge, version: string): Promise<DatabaseOverview> {
  const [figures, queues] = await ask(askClassic.broker(broker), askClassic.queues(broker));
  const read = objectOf(valueOf(figures));
  return overviewOf(version, read.UptimeMillis, beansOf(queues).length, read.CurrentConnectionsCount, [
    metric("messages", "Messages in the queues", read.TotalMessageCount),
    metric("added", "Added since the start", read.TotalEnqueueCount),
    metric("acknowledged", "Acknowledged since the start", read.TotalDequeueCount),
    metric("consumers", "Consumers", read.TotalConsumerCount),
    metric("connections", "Connections", read.CurrentConnectionsCount),
    metric("producers", "Producers", read.TotalProducerCount),
    metric("memory", "Memory used", read.MemoryPercentUsage, share(read.MemoryLimit)),
    metric("store", "Store used", read.StorePercentUsage, share(read.StoreLimit)),
    metric("temp", "Temporary store used", read.TempPercentUsage, { unit: "percent" }),
  ]);
}
