/** The topic a read is of: the one that was named or, of one with partitions, the partition that was. */
import { figureOf, memberOf } from "./answer";
import type { Reader } from "./client";
import { notPulsar, PulsarError } from "./errors";
import { partitionOf, type Topic } from "./names";

const NONE = "This topic has no partitions. Leave partition out. Nothing was read.";

/** How many partitions a topic has, 0 for one without, or a refusal where it does not exist. Opens nothing. */
export async function countPartitions(reader: Reader, topic: Topic): Promise<number> {
  const partitions = figureOf(memberOf(await reader.read({ name: "partitions", topic }), "partitions"));
  if (partitions === undefined || !Number.isInteger(partitions) || partitions < 0) throw notPulsar();
  return partitions;
}

/** The number of partitions of a topic as a sentence. */
export const inPartitions = (partitions: number): string =>
  `This topic has ${partitions.toLocaleString("en-US")} partition${partitions === 1 ? "" : "s"}.`;

export async function topicToRead(reader: Reader, topic: Topic, partition: number | undefined): Promise<Topic> {
  const partitions = await countPartitions(reader, topic);
  if (partitions === 0) {
    if (partition !== undefined) throw new PulsarError("query", NONE);
    return topic;
  }
  if (partition !== undefined && partition < partitions) return partitionOf(topic, partition);
  const which = partitions === 1 ? "0" : `from 0 to ${(partitions - 1).toLocaleString("en-US")}`;
  throw new PulsarError("query", `${inPartitions(partitions)} Give partition ${which}. Nothing was read.`);
}
