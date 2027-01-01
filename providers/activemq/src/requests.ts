/**
 * Every request the package can send. Each is a row of the table below, sent to one address with one method: the
 * attributes that are read and the operation that is run stand in the row, and a caller gives a name, a count or a
 * filter for its arguments alone. `BridgeRequest` is made here and nowhere else, and the client takes nothing but it.
 *
 * Every attribute is named, since a broker's MBean read whole may hold a connector with its password, and every
 * operation is written with its full signature, which is the text a broker's own policy compares.
 */
import { artemisName, classicName } from "./mbean-name";

interface Row {
  readonly engine: "artemis" | "activemq";
  readonly type: "read" | "exec";
  /** The MBean's name, with the parts a builder fills in. */
  readonly mbean: string;
  readonly attributes?: readonly string[];
  readonly operation?: string;
  /** What the request does, for the sentence that says a user may not. */
  readonly does: string;
}

type Table = Readonly<Record<string, Omit<Row, "engine">>>;

const BROKER = "{broker}";
const ARTEMIS_QUEUE = `${BROKER},component=addresses,address={address},subcomponent=queues,routing-type="{routing}",queue={queue}`;
const CLASSIC_QUEUE = `${BROKER},destinationType=Queue,destinationName={queue}`;

const read = (mbean: string, does: string, ...attributes: readonly string[]) => ({
  type: "read" as const,
  mbean,
  attributes: Object.freeze(attributes),
  does,
});
const exec = (mbean: string, does: string, operation: string) => ({ type: "exec" as const, mbean, operation, does });

const ARTEMIS = {
  open: read("org.apache.activemq.artemis:broker=*", "read the broker's name and version", "Name", "Version", "Active"),
  queues: exec(BROKER, "list the queues", "listQueues(java.lang.String,int,int)"),
  addresses: exec(BROKER, "list the addresses", "listAddresses(java.lang.String,int,int)"),
  consumers: exec(BROKER, "list the consumers", "listConsumers(java.lang.String,int,int)"),
  connections: exec(BROKER, "list the connections", "listConnections(java.lang.String,int,int)"),
  settings: exec(BROKER, "read the settings of an address", "getAddressSettingsAsJSON(java.lang.String)"),
  diverts: read(
    `${BROKER},component=addresses,address={address},subcomponent=diverts,*`,
    "read the diverts of an address",
    "UniqueName",
    "ForwardingAddress",
    "Filter",
    "Exclusive",
    "RoutingType",
  ),
  broker: read(
    BROKER,
    "read the broker's figures",
    "UptimeMillis",
    "ConnectionCount",
    "TotalConsumerCount",
    "TotalMessageCount",
    "TotalMessagesAdded",
    "TotalMessagesAcknowledged",
    "QueueCount",
    "AddressCount",
    "AddressMemoryUsage",
    "GlobalMaxSize",
    "DiskStoreUsage",
    "MaxDiskUsage",
    "DivertNames",
    "BridgeNames",
  ),
  figures: read(
    ARTEMIS_QUEUE,
    "read the figures of a queue",
    "Name",
    "MessageCount",
    "DeliveringCount",
    "ScheduledCount",
  ),
  browse: exec(ARTEMIS_QUEUE, "look at the messages of a queue", "browse(int,int)"),
  browseWhere: exec(ARTEMIS_QUEUE, "look at the messages of a queue", "browse(int,int,java.lang.String)"),
} satisfies Table;

const CLASSIC = {
  open: read(
    "org.apache.activemq:type=Broker,brokerName=*",
    "read the broker's name and version",
    "BrokerName",
    "BrokerVersion",
  ),
  queues: read(
    `${BROKER},destinationType=Queue,destinationName=*`,
    "list the queues",
    "Name",
    "QueueSize",
    "InFlightCount",
    "ConsumerCount",
    "ProducerCount",
    "EnqueueCount",
    "DequeueCount",
    "ExpiredCount",
    "Paused",
    "DLQ",
  ),
  topics: read(
    `${BROKER},destinationType=Topic,destinationName=*`,
    "list the topics",
    "Name",
    "ConsumerCount",
    "ProducerCount",
    "EnqueueCount",
    "DequeueCount",
  ),
  subscriptions: read(
    `${BROKER},destinationType=Topic,destinationName=*,endpoint=Consumer,*`,
    "list the subscriptions",
    "ClientId",
    "SubscriptionName",
    "DestinationName",
    "Selector",
    "Active",
    "PendingQueueSize",
    "DispatchedQueueSize",
    "EnqueueCounter",
    "DequeueCounter",
  ),
  consumers: read(
    `${BROKER},destinationType=Queue,destinationName=*,endpoint=Consumer,*`,
    "list the consumers",
    "DestinationName",
    "ClientId",
    "ConnectionId",
    "Selector",
    "DispatchedQueueSize",
    "PrefetchSize",
    "Exclusive",
    "SlowConsumer",
    "DequeueCounter",
  ),
  connections: read(
    `${BROKER},connector=clientConnectors,connectorName=*,connectionViewType=clientId,connectionName=*`,
    "list the connections",
    "ClientId",
    "RemoteAddress",
    "UserName",
    "Connected",
    "Slow",
    "DispatchQueueSize",
    "ActiveTransactionCount",
  ),
  broker: read(
    BROKER,
    "read the broker's figures",
    "UptimeMillis",
    "CurrentConnectionsCount",
    "TotalConsumerCount",
    "TotalProducerCount",
    "TotalMessageCount",
    "TotalEnqueueCount",
    "TotalDequeueCount",
    "MemoryPercentUsage",
    "MemoryLimit",
    "StorePercentUsage",
    "StoreLimit",
    "TempPercentUsage",
  ),
  figures: read(CLASSIC_QUEUE, "read the figures of a queue", "Name", "QueueSize", "ExpiredCount"),
  // Alone, since a broker that does not know one attribute answers none of a request: 5.19.13 has none of this name.
  browseBound: read(CLASSIC_QUEUE, "read how many messages a browse shows", "MaxBrowsePageSize"),
  browse: exec(CLASSIC_QUEUE, "look at the messages of a queue", "browse()"),
  browseWhere: exec(CLASSIC_QUEUE, "look at the messages of a queue", "browse(java.lang.String)"),
  message: exec(CLASSIC_QUEUE, "look at a message", "getMessage(java.lang.String)"),
} satisfies Table;

function closed<Rows extends Table>(engine: Row["engine"], rows: Rows): Readonly<Record<keyof Rows, Row>> {
  const entries = Object.entries(rows).map(([id, row]) => [id, Object.freeze({ engine, ...row })]);
  return Object.freeze(Object.fromEntries(entries) as Record<keyof Rows, Row>);
}

/** The closed table, by engine id and by the request's own name. */
export const ACTIVEMQ_REQUESTS = Object.freeze({
  artemis: closed("artemis", ARTEMIS),
  activemq: closed("activemq", CLASSIC),
});

const BUILT = Symbol("built by this module");

/** What is sent of a request, as the bridge reads it. */
export interface RequestBody {
  readonly type: Row["type"];
  readonly mbean: string;
  readonly attribute?: readonly string[];
  readonly operation?: string;
  readonly arguments?: readonly (string | number)[];
  readonly config?: { readonly maxCollectionSize: number };
}

export interface BridgeRequest {
  readonly [BUILT]: true;
  /** The request's name in the table. */
  readonly id: string;
  readonly does: string;
  readonly body: RequestBody;
}

interface Filled {
  readonly parts?: Readonly<Record<string, string>>;
  readonly args?: readonly (string | number)[];
  readonly most?: number;
}

const build =
  <Id extends string>(rows: Readonly<Record<Id, Row>>) =>
  (id: Id, { parts = {}, args = [], most }: Filled = {}): BridgeRequest => {
    const { type, mbean, attributes, operation, does } = rows[id];
    return Object.freeze({
      [BUILT]: true as const,
      id,
      does,
      body: Object.freeze({
        type,
        // One pass over the row's own text, so a name that holds such a word itself stays a name.
        mbean: mbean.replace(/\{([a-z]+)\}/g, (_, part: string) => parts[part] as string),
        ...(attributes === undefined ? {} : { attribute: attributes }),
        ...(operation === undefined ? {} : { operation, arguments: args }),
        ...(most === undefined ? {} : { config: { maxCollectionSize: most } }),
      }),
    });
  };

export type RoutingType = "anycast" | "multicast";

/** A queue of Artemis by what its MBean is named with. */
export interface ArtemisQueue {
  readonly address: string;
  readonly routing: RoutingType;
  readonly queue: string;
}

const artemis = build(ACTIVEMQ_REQUESTS.artemis);
const isField = (field: "name" | "address" | "queue", value: string): string =>
  JSON.stringify({ field, operation: "EQUALS", value });
const artemisParts = (broker: string, { address, routing, queue }: ArtemisQueue) => ({
  broker,
  address: artemisName(address),
  routing,
  queue: artemisName(queue),
});

/** The requests of Artemis. `broker` is the MBean name the opening rebuilt (open.ts). */
export const askArtemis = Object.freeze({
  open: () => artemis("open"),
  queues: (broker: string, most: number) => artemis("queues", { parts: { broker }, args: ["", 1, most] }),
  queueNamed: (broker: string, name: string) =>
    artemis("queues", { parts: { broker }, args: [isField("name", name), 1, 2] }),
  queuesOf: (broker: string, address: string, most: number) =>
    artemis("queues", { parts: { broker }, args: [isField("address", address), 1, most] }),
  addresses: (broker: string, most: number) => artemis("addresses", { parts: { broker }, args: ["", 1, most] }),
  consumers: (broker: string, queue: string | undefined, most: number) =>
    artemis("consumers", { parts: { broker }, args: [queue === undefined ? "" : isField("queue", queue), 1, most] }),
  connections: (broker: string, most: number) => artemis("connections", { parts: { broker }, args: ["", 1, most] }),
  settings: (broker: string, address: string) => artemis("settings", { parts: { broker }, args: [address] }),
  diverts: (broker: string, address: string) =>
    artemis("diverts", { parts: { broker, address: artemisName(address) } }),
  broker: (broker: string) => artemis("broker", { parts: { broker } }),
  figures: (broker: string, queue: ArtemisQueue) => artemis("figures", { parts: artemisParts(broker, queue) }),
  browse: (broker: string, queue: ArtemisQueue, page: number, size: number, filter: string | undefined) =>
    filter === undefined
      ? artemis("browse", { parts: artemisParts(broker, queue), args: [page, size] })
      : artemis("browseWhere", { parts: artemisParts(broker, queue), args: [page, size, filter] }),
});

const classic = build(ACTIVEMQ_REQUESTS.activemq);
const classicParts = (broker: string, queue: string) => ({ broker, queue: classicName(queue) });

/** The requests of ActiveMQ Classic. */
export const askClassic = Object.freeze({
  open: () => classic("open"),
  queues: (broker: string) => classic("queues", { parts: { broker } }),
  topics: (broker: string) => classic("topics", { parts: { broker } }),
  subscriptions: (broker: string) => classic("subscriptions", { parts: { broker } }),
  consumers: (broker: string) => classic("consumers", { parts: { broker } }),
  connections: (broker: string) => classic("connections", { parts: { broker } }),
  broker: (broker: string) => classic("broker", { parts: { broker } }),
  figures: (broker: string, queue: string) => classic("figures", { parts: classicParts(broker, queue) }),
  browseBound: (broker: string, queue: string) => classic("browseBound", { parts: classicParts(broker, queue) }),
  browse: (broker: string, queue: string, most: number, filter: string | undefined) =>
    filter === undefined
      ? classic("browse", { parts: classicParts(broker, queue), most })
      : classic("browseWhere", { parts: classicParts(broker, queue), args: [filter], most }),
  message: (broker: string, queue: string, id: string) =>
    classic("message", { parts: classicParts(broker, queue), args: [id] }),
});
