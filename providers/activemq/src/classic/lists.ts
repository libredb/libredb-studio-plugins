/** The lists of ActiveMQ Classic, each the attributes of the MBeans of one kind. */
import { type JsonObject, objectOf, objectsOf } from "../answer";
import { BOUNDS } from "../bounds";
import { type Reply, valueOf } from "../client";
import { hiddenTopics } from "../notices";
import { askClassic, type BridgeRequest } from "../requests";
import { type Bridge, column, type Listing, type Table, tableOf } from "../table";
import { cellOf, nameOf, textOf, wordOf } from "../values";

const QUEUES: Listing = {
  what: "queues",
  most: BOUNDS.listed,
  columns: [
    column("name", "string", "Name", nameOf),
    column("messages", "number", "QueueSize", cellOf),
    column("in_flight", "number", "InFlightCount", cellOf),
    column("consumers", "number", "ConsumerCount", cellOf),
    column("producers", "number", "ProducerCount", cellOf),
    column("enqueued", "number", "EnqueueCount", cellOf),
    column("dequeued", "number", "DequeueCount", cellOf),
    column("expired", "number", "ExpiredCount", cellOf),
    column("paused", "boolean", "Paused", cellOf),
    column("dead_letter", "boolean", "DLQ", cellOf),
  ],
};
export const TOPICS: Listing = {
  what: "topics",
  most: BOUNDS.listed,
  columns: [
    column("name", "string", "Name", nameOf),
    column("consumers", "number", "ConsumerCount", cellOf),
    column("producers", "number", "ProducerCount", cellOf),
    column("enqueued", "number", "EnqueueCount", cellOf),
    column("dequeued", "number", "DequeueCount", cellOf),
  ],
};
export const SUBSCRIPTIONS: Listing = {
  what: "subscriptions",
  most: BOUNDS.listed,
  columns: [
    column("client_id", "string", "ClientId", textOf),
    column("name", "string", "SubscriptionName", nameOf),
    column("topic", "string", "DestinationName", textOf),
    column("selector", "string", "Selector", wordOf),
    column("active", "boolean", "Active", cellOf),
    column("waiting", "number", "PendingQueueSize", cellOf),
    column("out_for_delivery", "number", "DispatchedQueueSize", cellOf),
    column("enqueued", "number", "EnqueueCounter", cellOf),
    column("dequeued", "number", "DequeueCounter", cellOf),
  ],
};
const CONSUMERS: Listing = {
  what: "consumers",
  most: BOUNDS.clients,
  columns: [
    column("queue", "string", "DestinationName", textOf),
    column("client_id", "string", "ClientId", textOf),
    column("connection_id", "string", "ConnectionId", textOf),
    column("selector", "string", "Selector", wordOf),
    column("out_for_delivery", "number", "DispatchedQueueSize", cellOf),
    column("prefetch", "number", "PrefetchSize", cellOf),
    column("exclusive", "boolean", "Exclusive", cellOf),
    column("slow", "boolean", "SlowConsumer", cellOf),
    column("dequeued", "number", "DequeueCounter", cellOf),
  ],
};
const CONNECTIONS: Listing = {
  what: "connections",
  most: BOUNDS.clients,
  columns: [
    column("client_id", "string", "ClientId", textOf),
    column("remote_address", "string", "RemoteAddress", textOf),
    column("user", "string", "UserName", textOf),
    column("connected", "boolean", "Connected", cellOf),
    column("slow", "boolean", "Slow", cellOf),
    column("waiting", "number", "DispatchQueueSize", cellOf),
    column("transactions", "number", "ActiveTransactionCount", cellOf),
  ],
};

/** The attributes of each MBean of a reading: where there is none of its kind, the broker answers that it has nothing. */
export function beansOf(reply: Reply | undefined): readonly JsonObject[] {
  if (reply?.refusal?.reason === "missing") return [];
  return objectsOf(Object.values(objectOf(valueOf(reply))));
}

const beans = async ({ ask }: Bridge, request: BridgeRequest): Promise<readonly JsonObject[]> => {
  const [reply] = await ask(request);
  return beansOf(reply);
};

const ADVISORY = "ActiveMQ.Advisory.";
const isAdvisory = ({ Name: name }: JsonObject): boolean => typeof name === "string" && name.startsWith(ADVISORY);
/** A consumer of a topic has a name only where its subscription is a durable one. */
const isDurable = ({ SubscriptionName: name }: JsonObject): boolean => typeof name === "string" && name !== "";
export const durableOf = (reply: Reply | undefined): readonly JsonObject[] => beansOf(reply).filter(isDurable);

export const classicQueues = (bridge: Bridge) => beans(bridge, askClassic.queues(bridge.broker));
const allTopics = (bridge: Bridge) => beans(bridge, askClassic.topics(bridge.broker));
export const classicTopics = async (bridge: Bridge) => (await allTopics(bridge)).filter((each) => !isAdvisory(each));
export const classicSubscriptions = async (bridge: Bridge) =>
  (await beans(bridge, askClassic.subscriptions(bridge.broker))).filter(isDurable);

/** A subscription by its client and its own name, a slash between them: two clients may have one of the same name. */
export const subscriptionName = ({ ClientId: client, SubscriptionName: name }: JsonObject): string =>
  [client, name].map((part) => nameOf(part).replace(/[%/]/g, encodeURIComponent)).join("/");

export const CLASSIC_LISTS = Object.freeze({
  queues: async (bridge: Bridge): Promise<Table> => tableOf(QUEUES, await classicQueues(bridge)),
  async topics(bridge: Bridge): Promise<Table> {
    const all = await allTopics(bridge);
    const own = all.filter((each) => !isAdvisory(each));
    const table = tableOf(TOPICS, own);
    const hidden = all.length - own.length;
    return hidden === 0 ? table : { ...table, notices: [...table.notices, hiddenTopics(hidden)] };
  },
  subscriptions: async (bridge: Bridge): Promise<Table> => tableOf(SUBSCRIPTIONS, await classicSubscriptions(bridge)),
  async consumers(bridge: Bridge, queue: string | undefined): Promise<Table> {
    const all = await beans(bridge, askClassic.consumers(bridge.broker));
    return tableOf(CONSUMERS, queue === undefined ? all : all.filter((each) => each.DestinationName === queue));
  },
  connections: async (bridge: Bridge): Promise<Table> =>
    tableOf(CONNECTIONS, await beans(bridge, askClassic.connections(bridge.broker))),
});
