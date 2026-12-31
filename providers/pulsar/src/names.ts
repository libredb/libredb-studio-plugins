/**
 * The names of tenants, namespaces and topics: which of them a request over HTTP can be asked for, and how they are
 * written there. The server cannot be asked for the others: a slash or a semicolon ends the name for it, encoded or not.
 */

/** A topic by its three parts, the last one as the server has it. */
export interface Topic {
  readonly tenant: string;
  readonly namespace: string;
  readonly topic: string;
}

const PLACE = /^[A-Za-z0-9_=:.-]{1,256}$/;
const MAX_TOPIC = 1_024;
const PERSISTENT = "persistent://";
const NOT_IN_A_TOPIC = /[\p{Cc}/;]/u;
const PARTITION = /^([\s\S]+)-partition-(0|[1-9]\d*)$/;
/** The greatest number of a partition. The server takes a name with a greater one for a topic of its own. */
const MAX_PARTITION = 2_147_483_647;

const TOPIC_FORM =
  "topic is tenant/namespace/topic, or persistent:// and that, at most 1,024 characters. The last part takes no slash, no semicolon and no control character. Nothing was sent.";
const SCALABLE = "The messages of a scalable topic cannot be read over the admin API. Nothing was sent.";
const NON_PERSISTENT = "A non-persistent topic stores no messages. Nothing was sent.";

/** Two dots and one are places of a path and no name in it. */
const isDots = (name: string): boolean => name === "." || name === "..";

/** Whether `name` can be the name of a tenant or a namespace. */
export const isPlaceName = (name: string): boolean => PLACE.test(name) && !isDots(name);

export const isTopicName = (name: string): boolean =>
  name !== "" && !isDots(name) && name.isWellFormed() && !NOT_IN_A_TOPIC.test(name);

/** The topic `text` names, or why it names none a request can be sent for. */
export function readTopic(text: string): Topic | { readonly refusal: string } {
  if (text.startsWith("topic://")) return { refusal: SCALABLE };
  if (text.startsWith("non-persistent://")) return { refusal: NON_PERSISTENT };
  if (text.length > MAX_TOPIC) return { refusal: TOPIC_FORM };
  const parts = (text.startsWith(PERSISTENT) ? text.slice(PERSISTENT.length) : text).split("/");
  const [tenant = "", namespace = "", topic = ""] = parts;
  if (parts.length !== 3 || !isPlaceName(tenant) || !isPlaceName(namespace) || !isTopicName(topic)) {
    return { refusal: TOPIC_FORM };
  }
  return { tenant, namespace, topic };
}

export const topicText = ({ tenant, namespace, topic }: Topic): string => `${tenant}/${namespace}/${topic}`;

export const partitionOf = (topic: Topic, partition: number): Topic => ({
  ...topic,
  topic: `${topic.topic}-partition-${partition}`,
});

/** The topic whose partition this is by its name, or itself. */
export function withoutPartition(topic: Topic): Topic {
  const [, whole, number] = PARTITION.exec(topic.topic) ?? [];
  return whole === undefined || Number(number) > MAX_PARTITION ? topic : { ...topic, topic: whole };
}

/** The last part of a name the server lists as `<scheme>://<tenant>/<namespace>/<topic>`, or undefined for another. */
export function listedTopic(name: unknown, scheme: string, tenant: string, namespace: string): string | undefined {
  const before = `${scheme}://${tenant}/${namespace}/`;
  if (typeof name !== "string" || !name.startsWith(before)) return undefined;
  const topic = name.slice(before.length);
  return isTopicName(topic) ? topic : undefined;
}

/** `name` as one part of a path. */
export const encoded = (name: string): string =>
  encodeURIComponent(name).replaceAll(
    /[!'()*]/g,
    (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
