/** The overview of an Artemis broker, from one reading of its figures. */
import type { DatabaseOverview, OverviewMetric } from "@libredb/provider-sdk/calls";
import { objectOf } from "../answer";
import { valueOf } from "../client";
import { metric, mib, overviewOf, percent } from "../panel";
import { askArtemis } from "../requests";
import type { Bridge } from "../table";
import { countOf } from "../values";

const lengthOf = (list: unknown): number | undefined => (Array.isArray(list) ? list.length : undefined);

/** The disk's share, and how near it is to the one at which the broker makes senders wait. */
function disk(used: unknown, most: unknown): readonly OverviewMetric[] {
  if (typeof used !== "number") return [];
  const share = percent(used);
  if (typeof most !== "number" || most <= 0) return metric("disk", "Disk", share, { unit: "percent" });
  const status = share >= most ? "critical" : share >= most * 0.9 ? "warning" : "ok";
  return metric("disk", "Disk", share, {
    unit: "percent",
    status,
    detail: `The broker makes senders wait at ${most}%.`,
  });
}

function memory(used: unknown, most: unknown): readonly OverviewMetric[] {
  if (typeof used !== "number" || typeof most !== "number" || most <= 0) return [];
  return metric("memory", "Memory used", percent(used / most), { unit: "percent", detail: `Of ${mib(most)}.` });
}

export async function artemisOverview({ broker, ask }: Bridge, version: string): Promise<DatabaseOverview> {
  const [reply] = await ask(askArtemis.broker(broker));
  const read = objectOf(valueOf(reply));
  return overviewOf(version, read.UptimeMillis, countOf(read.QueueCount), read.ConnectionCount, [
    metric("messages", "Messages in the queues", read.TotalMessageCount),
    metric("added", "Added since the start", read.TotalMessagesAdded),
    metric("acknowledged", "Acknowledged since the start", read.TotalMessagesAcknowledged),
    metric("consumers", "Consumers", read.TotalConsumerCount),
    metric("connections", "Connections", read.ConnectionCount),
    memory(read.AddressMemoryUsage, read.GlobalMaxSize),
    disk(read.DiskStoreUsage, read.MaxDiskUsage),
    metric("addresses", "Addresses", read.AddressCount),
    metric("diverts", "Diverts", lengthOf(read.DivertNames)),
    metric("bridges", "Bridges", lengthOf(read.BridgeNames)),
  ]);
}
