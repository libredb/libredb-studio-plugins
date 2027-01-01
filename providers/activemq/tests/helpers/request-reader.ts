/**
 * A reading of what the package sends that shares nothing with it: the name of an MBean taken apart by the rules of
 * JMX, and the requests the package may send, written out by hand. Anything else throws, so a test or a live run that
 * reads every request finds one that is no row of this table.
 */

/** The parts of an MBean's name: a value without its quotes, and whether it, or the whole name, is a pattern. */
export interface MBean {
  readonly domain: string;
  readonly parts: ReadonlyMap<string, { readonly value: string; readonly pattern: boolean; readonly quoted: boolean }>;
  readonly open: boolean;
}

export function readMBean(name: string): MBean {
  const colon = name.indexOf(":");
  const domain = name.slice(0, colon);
  if (colon < 1 || /[*?]/.test(domain)) throw new Error(`no domain in ${name}`);
  const parts: [string, { value: string; pattern: boolean; quoted: boolean }][] = [];
  let open = false;
  let at = colon + 1;
  while (at < name.length) {
    if (name.slice(at) === "*") {
      open = true;
      at = name.length;
      break;
    }
    const equals = name.indexOf("=", at);
    const key = name.slice(at, equals);
    if (equals === -1 || !/^[A-Za-z-]+$/.test(key)) throw new Error(`no part at ${at} of ${name}`);
    at = equals + 1;
    let value = "";
    let pattern = false;
    const quoted = name[at] === '"';
    if (quoted) {
      for (at += 1; name[at] !== '"'; at += 1) {
        if (at >= name.length || name[at] === "\n") throw new Error(`an open quote in ${name}`);
        if (name[at] === "\\") {
          at += 1;
          if (!'\\"*?n'.includes(name[at] ?? " ")) throw new Error(`an escape of no meaning in ${name}`);
          value += name[at] === "n" ? "\n" : name[at];
        } else {
          pattern ||= name[at] === "*" || name[at] === "?";
          value += name[at];
        }
      }
      at += 1;
    } else {
      const end = name.indexOf(",", at);
      value = name.slice(at, end === -1 ? name.length : end);
      if (value === "" || /[=:"\n]/.test(value)) throw new Error(`no value at ${at} of ${name}`);
      pattern = /[*?]/.test(value);
      at = end === -1 ? name.length : end;
    }
    parts.push([key, { value, pattern, quoted }]);
    if (at < name.length) {
      if (name[at] !== "," || at + 1 === name.length) throw new Error(`no comma at ${at} of ${name}`);
      at += 1;
    }
  }
  const map = new Map(parts);
  if (map.size !== parts.length) throw new Error(`a part twice in ${name}`);
  return { domain, parts: map, open };
}

const ARTEMIS = "org.apache.activemq.artemis";
const CLASSIC = "org.apache.activemq";

/** A value a row leaves to a name; one in quotes, or one that is not. */
const QUOTED = Symbol("a name in quotes");
const PLAIN = Symbol("a name");
type Value = string | typeof QUOTED | typeof PLAIN;

interface Row {
  readonly engine: "artemis" | "activemq";
  readonly id: string;
  readonly parts: Readonly<Record<string, Value>>;
  readonly open?: true;
  readonly attributes?: readonly string[];
  readonly operation?: string;
  /** What each argument is: a fixed value, or what it has to match. */
  readonly args?: readonly (string | number | ((value: unknown) => boolean))[];
}

const isText = (value: unknown): boolean => typeof value === "string";
const upTo = (most: number) => (value: unknown) =>
  Number.isInteger(value) && Number(value) >= 1 && Number(value) <= most;
const isField = (field: string) => (value: unknown) => {
  if (value === "") return false;
  const read = JSON.parse(String(value)) as Record<string, unknown>;
  return (
    Object.keys(read).join() === "field,operation,value" &&
    read.field === field &&
    read.operation === "EQUALS" &&
    isText(read.value)
  );
};

type Parts = Readonly<Record<string, Value>>;
const broker: Parts = { broker: QUOTED };
const artemisQueue: Parts = {
  ...broker,
  component: "addresses",
  address: QUOTED,
  subcomponent: "queues",
  "routing-type": QUOTED,
  queue: QUOTED,
};
const classicBroker: Parts = { type: "Broker", brokerName: PLAIN };
const classicQueue: Parts = { ...classicBroker, destinationType: "Queue", destinationName: PLAIN };
const LIST = (name: string) => `list${name}(java.lang.String,int,int)`;

export const ROWS: readonly Row[] = [
  { engine: "artemis", id: "open", parts: { broker: "*" }, attributes: ["Name", "Version", "Active"] },
  { engine: "artemis", id: "queues", parts: broker, operation: LIST("Queues"), args: ["", 1, upTo(10_001)] },
  { engine: "artemis", id: "queueNamed", parts: broker, operation: LIST("Queues"), args: [isField("name"), 1, 2] },
  { engine: "artemis", id: "queuesOf", parts: broker, operation: LIST("Queues"), args: [isField("address"), 1, 1_001] },
  { engine: "artemis", id: "addresses", parts: broker, operation: LIST("Addresses"), args: ["", 1, 10_001] },
  { engine: "artemis", id: "consumers", parts: broker, operation: LIST("Consumers"), args: ["", 1, 1_001] },
  {
    engine: "artemis",
    id: "consumersOf",
    parts: broker,
    operation: LIST("Consumers"),
    args: [isField("queue"), 1, 1_001],
  },
  { engine: "artemis", id: "connections", parts: broker, operation: LIST("Connections"), args: ["", 1, 1_001] },
  {
    engine: "artemis",
    id: "settings",
    parts: broker,
    operation: "getAddressSettingsAsJSON(java.lang.String)",
    args: [isText],
  },
  {
    engine: "artemis",
    id: "diverts",
    parts: { ...broker, component: "addresses", address: QUOTED, subcomponent: "diverts" },
    open: true,
    attributes: ["UniqueName", "ForwardingAddress", "Filter", "Exclusive", "RoutingType"],
  },
  {
    engine: "artemis",
    id: "broker",
    parts: broker,
    attributes: [
      ...["UptimeMillis", "ConnectionCount", "TotalConsumerCount", "TotalMessageCount", "TotalMessagesAdded"],
      ...["TotalMessagesAcknowledged", "QueueCount", "AddressCount", "AddressMemoryUsage", "GlobalMaxSize"],
      ...["DiskStoreUsage", "MaxDiskUsage", "DivertNames", "BridgeNames"],
    ],
  },
  {
    engine: "artemis",
    id: "figures",
    parts: artemisQueue,
    attributes: ["Name", "MessageCount", "DeliveringCount", "ScheduledCount"],
  },
  {
    engine: "artemis",
    id: "browse",
    parts: artemisQueue,
    operation: "browse(int,int)",
    args: [upTo(201), upTo(1_001)],
  },
  {
    engine: "artemis",
    id: "browseWhere",
    parts: artemisQueue,
    operation: "browse(int,int,java.lang.String)",
    args: [upTo(201), upTo(1_001), isText],
  },
  {
    engine: "activemq",
    id: "open",
    parts: { type: "Broker", brokerName: "*" },
    attributes: ["BrokerName", "BrokerVersion"],
  },
  {
    engine: "activemq",
    id: "queues",
    parts: { ...classicBroker, destinationType: "Queue", destinationName: "*" },
    attributes: [
      ...["Name", "QueueSize", "InFlightCount", "ConsumerCount", "ProducerCount", "EnqueueCount", "DequeueCount"],
      ...["ExpiredCount", "Paused", "DLQ"],
    ],
  },
  {
    engine: "activemq",
    id: "topics",
    parts: { ...classicBroker, destinationType: "Topic", destinationName: "*" },
    attributes: ["Name", "ConsumerCount", "ProducerCount", "EnqueueCount", "DequeueCount"],
  },
  {
    engine: "activemq",
    id: "subscriptions",
    parts: { ...classicBroker, destinationType: "Topic", destinationName: "*", endpoint: "Consumer" },
    open: true,
    attributes: [
      ...["ClientId", "SubscriptionName", "DestinationName", "Selector", "Active", "PendingQueueSize"],
      ...["DispatchedQueueSize", "EnqueueCounter", "DequeueCounter"],
    ],
  },
  {
    engine: "activemq",
    id: "consumers",
    parts: { ...classicBroker, destinationType: "Queue", destinationName: "*", endpoint: "Consumer" },
    open: true,
    attributes: [
      ...["DestinationName", "ClientId", "ConnectionId", "Selector", "DispatchedQueueSize", "PrefetchSize"],
      ...["Exclusive", "SlowConsumer", "DequeueCounter"],
    ],
  },
  {
    engine: "activemq",
    id: "connections",
    parts: {
      ...classicBroker,
      connector: "clientConnectors",
      connectorName: "*",
      connectionViewType: "clientId",
      connectionName: "*",
    },
    attributes: [
      ...["ClientId", "RemoteAddress", "UserName", "Connected", "Slow", "DispatchQueueSize"],
      "ActiveTransactionCount",
    ],
  },
  {
    engine: "activemq",
    id: "broker",
    parts: classicBroker,
    attributes: [
      ...["UptimeMillis", "CurrentConnectionsCount", "TotalConsumerCount", "TotalProducerCount", "TotalMessageCount"],
      ...["TotalEnqueueCount", "TotalDequeueCount", "MemoryPercentUsage", "MemoryLimit", "StorePercentUsage"],
      ...["StoreLimit", "TempPercentUsage"],
    ],
  },
  { engine: "activemq", id: "figures", parts: classicQueue, attributes: ["Name", "QueueSize", "ExpiredCount"] },
  { engine: "activemq", id: "browseBound", parts: classicQueue, attributes: ["MaxBrowsePageSize"] },
  { engine: "activemq", id: "browse", parts: classicQueue, operation: "browse()", args: [] },
  {
    engine: "activemq",
    id: "browseWhere",
    parts: classicQueue,
    operation: "browse(java.lang.String)",
    args: [isText],
  },
  {
    engine: "activemq",
    id: "message",
    parts: classicQueue,
    operation: "getMessage(java.lang.String)",
    args: [isText],
  },
];

export interface SentRequest {
  readonly type?: unknown;
  readonly mbean?: unknown;
  readonly attribute?: unknown;
  readonly operation?: unknown;
  readonly arguments?: unknown;
  readonly config?: unknown;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function matches(row: Row, mbean: MBean, request: SentRequest): boolean {
  const { parts, open = false, attributes, operation, args = [] } = row;
  const names = Object.keys(parts);
  if (mbean.domain !== (row.engine === "artemis" ? ARTEMIS : CLASSIC) || mbean.open !== open) return false;
  if (!same([...mbean.parts.keys()].sort(), [...names].sort())) return false;
  const fits = names.every((name) => {
    const { value, pattern, quoted } = mbean.parts.get(name) as { value: string; pattern: boolean; quoted: boolean };
    const wanted = parts[name];
    if (typeof wanted === "string") return !quoted && value === wanted;
    return !pattern && quoted === (wanted === QUOTED);
  });
  if (!fits) return false;
  const given = request.arguments;
  return attributes === undefined
    ? request.operation === operation &&
        Array.isArray(given) &&
        given.length === args.length &&
        args.every((each, at) => (typeof each === "function" ? each(given[at]) : each === given[at]))
    : same(request.attribute, attributes) && given === undefined && request.operation === undefined;
}

const keysOf = ({ operation }: Row, config: boolean): string[] =>
  [
    "type",
    "mbean",
    ...(operation === undefined ? ["attribute"] : ["operation", "arguments"]),
    ...(config ? ["config"] : []),
  ].sort();

export interface ReadRequest {
  readonly engine: Row["engine"];
  readonly id: string;
  readonly mbean: MBean;
  readonly body: SentRequest;
}

/** The row a request is of. */
export function readRequest(request: SentRequest): ReadRequest {
  const mbean = readMBean(String(request.mbean));
  const rows = ROWS.filter((row) => matches(row, mbean, request));
  const [row] = rows;
  if (row === undefined || rows.length > 1) throw new Error(`no row of the table: ${JSON.stringify(request)}`);
  const looks = row.engine === "activemq" && row.id.startsWith("browse") && row.operation !== undefined;
  if (
    request.type !== (row.operation === undefined ? "read" : "exec") ||
    !same(Object.keys(request).sort(), keysOf(row, looks))
  ) {
    throw new Error(`another form than its row has: ${JSON.stringify(request)}`);
  }
  if (looks) {
    const { maxCollectionSize, ...rest } = request.config as Record<string, unknown>;
    if (!upTo(401)(maxCollectionSize) || Object.keys(rest).length > 0)
      throw new Error("another config than a browse has");
  }
  return { engine: row.engine, id: row.id, mbean, body: request };
}

/** Every request of a body that was sent. */
export function readBody(text: string): readonly ReadRequest[] {
  const body = JSON.parse(text) as SentRequest | readonly SentRequest[];
  const list = Array.isArray(body) ? (body as readonly SentRequest[]) : [body as SentRequest];
  if (list.length === 0 || list.length > 201) throw new Error(`${list.length} requests in one`);
  return list.map(readRequest);
}
