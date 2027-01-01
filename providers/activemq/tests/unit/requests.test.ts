/** The closed table, row by row, and that what is built of it is read as the same row by another reader. */
import { describe, expect, test } from "bun:test";
import { ACTIVEMQ_REQUESTS, askArtemis, askClassic, type BridgeRequest } from "../../src/requests";
import { readBody, readMBean, ROWS } from "../helpers/request-reader";

const A = 'org.apache.activemq.artemis:broker="0.0.0.0"';
const AQ = `${A},component=addresses,address="a",subcomponent=queues,routing-type="anycast",queue="q"`;
const C = "org.apache.activemq:type=Broker,brokerName=localhost";
const CQ = `${C},destinationType=Queue,destinationName=q`;
const queue = { address: "a", routing: "anycast", queue: "q" } as const;
const LIST = (name: string) => `list${name}(java.lang.String,int,int)`;
const field = (name: string, value: string) => `{"field":"${name}","operation":"EQUALS","value":"${value}"}`;

type Case = readonly [
  request: BridgeRequest,
  mbean: string,
  operation: string | readonly string[],
  args?: unknown[],
  most?: number,
];

const ARTEMIS: readonly Case[] = [
  [askArtemis.open(), "org.apache.activemq.artemis:broker=*", ["Name", "Version", "Active"]],
  [askArtemis.queues(A, 10_001), A, LIST("Queues"), ["", 1, 10_001]],
  [askArtemis.queueNamed(A, "q"), A, LIST("Queues"), [field("name", "q"), 1, 2]],
  [askArtemis.queuesOf(A, "a", 1_001), A, LIST("Queues"), [field("address", "a"), 1, 1_001]],
  [askArtemis.addresses(A, 10_001), A, LIST("Addresses"), ["", 1, 10_001]],
  [askArtemis.consumers(A, undefined, 1_001), A, LIST("Consumers"), ["", 1, 1_001]],
  [askArtemis.consumers(A, "q", 1_001), A, LIST("Consumers"), [field("queue", "q"), 1, 1_001]],
  [askArtemis.connections(A, 1_001), A, LIST("Connections"), ["", 1, 1_001]],
  [askArtemis.settings(A, "a"), A, "getAddressSettingsAsJSON(java.lang.String)", ["a"]],
  [
    askArtemis.diverts(A, "a"),
    `${A},component=addresses,address="a",subcomponent=diverts,*`,
    ["UniqueName", "ForwardingAddress", "Filter", "Exclusive", "RoutingType"],
  ],
  [
    askArtemis.broker(A),
    A,
    [
      ...["UptimeMillis", "ConnectionCount", "TotalConsumerCount", "TotalMessageCount", "TotalMessagesAdded"],
      ...["TotalMessagesAcknowledged", "QueueCount", "AddressCount", "AddressMemoryUsage", "GlobalMaxSize"],
      ...["DiskStoreUsage", "MaxDiskUsage", "DivertNames", "BridgeNames"],
    ],
  ],
  [askArtemis.figures(A, queue), AQ, ["Name", "MessageCount", "DeliveringCount", "ScheduledCount"]],
  [askArtemis.browse(A, queue, 1, 51, undefined), AQ, "browse(int,int)", [1, 51]],
  [askArtemis.browse(A, queue, 2, 1, "n = 1"), AQ, "browse(int,int,java.lang.String)", [2, 1, "n = 1"]],
];

const CLASSIC: readonly Case[] = [
  [askClassic.open(), "org.apache.activemq:type=Broker,brokerName=*", ["BrokerName", "BrokerVersion"]],
  [
    askClassic.queues(C),
    `${C},destinationType=Queue,destinationName=*`,
    [
      ...["Name", "QueueSize", "InFlightCount", "ConsumerCount", "ProducerCount", "EnqueueCount", "DequeueCount"],
      ...["ExpiredCount", "Paused", "DLQ"],
    ],
  ],
  [
    askClassic.topics(C),
    `${C},destinationType=Topic,destinationName=*`,
    ["Name", "ConsumerCount", "ProducerCount", "EnqueueCount", "DequeueCount"],
  ],
  [
    askClassic.subscriptions(C),
    `${C},destinationType=Topic,destinationName=*,endpoint=Consumer,*`,
    [
      ...["ClientId", "SubscriptionName", "DestinationName", "Selector", "Active", "PendingQueueSize"],
      ...["DispatchedQueueSize", "EnqueueCounter", "DequeueCounter"],
    ],
  ],
  [
    askClassic.consumers(C),
    `${C},destinationType=Queue,destinationName=*,endpoint=Consumer,*`,
    [
      ...["DestinationName", "ClientId", "ConnectionId", "Selector", "DispatchedQueueSize", "PrefetchSize"],
      ...["Exclusive", "SlowConsumer", "DequeueCounter"],
    ],
  ],
  [
    askClassic.connections(C),
    `${C},connector=clientConnectors,connectorName=*,connectionViewType=clientId,connectionName=*`,
    [...["ClientId", "RemoteAddress", "UserName", "Connected", "Slow", "DispatchQueueSize"], "ActiveTransactionCount"],
  ],
  [
    askClassic.broker(C),
    C,
    [
      ...["UptimeMillis", "CurrentConnectionsCount", "TotalConsumerCount", "TotalProducerCount", "TotalMessageCount"],
      ...["TotalEnqueueCount", "TotalDequeueCount", "MemoryPercentUsage", "MemoryLimit", "StorePercentUsage"],
      ...["StoreLimit", "TempPercentUsage"],
    ],
  ],
  [askClassic.figures(C, "q"), CQ, ["Name", "QueueSize", "ExpiredCount"]],
  [askClassic.browseBound(C, "q"), CQ, ["MaxBrowsePageSize"]],
  [askClassic.browse(C, "q", 51, undefined), CQ, "browse()", [], 51],
  [askClassic.browse(C, "q", 51, "n = 1"), CQ, "browse(java.lang.String)", ["n = 1"], 51],
  [askClassic.message(C, "q", "ID:x"), CQ, "getMessage(java.lang.String)", ["ID:x"]],
];

describe.each([
  ["artemis", ARTEMIS],
  ["activemq", CLASSIC],
] as const)("%s", (engine, cases) => {
  test("every request is sent as its row says, word for word", () => {
    for (const [{ body }, mbean, what, args, most] of cases) {
      const isRead = typeof what !== "string";
      expect(body).toEqual({
        type: isRead ? "read" : "exec",
        mbean,
        ...(isRead ? { attribute: what } : { operation: what, arguments: args as string[] }),
        ...(most === undefined ? {} : { config: { maxCollectionSize: most } }),
      });
    }
  });

  test("the table has these rows and no other, and every one is built", () => {
    expect(new Set(cases.map(([{ id }]) => id))).toEqual(new Set(Object.keys(ACTIVEMQ_REQUESTS[engine])));
  });

  test("another reader takes each for the same row", () => {
    const named = cases.map(([{ body }]) => readBody(JSON.stringify(body))[0]);
    expect(named.every((read) => read?.engine === engine)).toBeTrue();
    expect(new Set(named.map((read) => read?.id))).toEqual(
      new Set(ROWS.filter((row) => row.engine === engine).map(({ id }) => id)),
    );
  });

  test("nothing in the table can be changed", () => {
    for (const row of Object.values(ACTIVEMQ_REQUESTS[engine])) {
      expect(Object.isFrozen(row)).toBeTrue();
      if ("attributes" in row) expect(Object.isFrozen(row.attributes)).toBeTrue();
    }
  });
});

test("the table reads and runs, and writes, lists and searches nothing of the bridge's own", () => {
  const rows = Object.values(ACTIVEMQ_REQUESTS).flatMap((table) => Object.values(table));
  expect(new Set(rows.map(({ type }) => type))).toEqual(new Set(["read", "exec"]));
  expect(new Set(rows.flatMap(({ operation }) => (operation === undefined ? [] : [operation])))).toEqual(
    new Set([
      ...["Queues", "Addresses", "Consumers", "Connections"].map(LIST),
      "getAddressSettingsAsJSON(java.lang.String)",
      "browse(int,int)",
      "browse(int,int,java.lang.String)",
      "browse()",
      "browse(java.lang.String)",
      "getMessage(java.lang.String)",
    ]),
  );
});

test("a name that holds a part of the table's own text stays a name", () => {
  const name = '{broker}{queue},type=Broker,*"';
  const { mbean } = askArtemis.figures(A, { address: name, routing: "multicast", queue: name }).body;
  expect(readMBean(mbean).parts.get("queue")).toEqual({ value: name, pattern: false, quoted: true });
  expect(readMBean(mbean).parts.get("address")?.value).toBe(name);
  expect(askClassic.figures(C, name).body.mbean).toBe(
    `${C},destinationType=Queue,destinationName={broker}{queue}_type&amp;Broker_&ast;_`,
  );
});

describe("the other reader", () => {
  const sent = askClassic.browse(C, "q", 51, "n = 1").body;
  test.each<[string, object]>([
    ["another operation", { ...sent, operation: "purge()", arguments: [] }],
    ["an operation without its signature", { ...sent, operation: "browse" }],
    ["another type", { ...sent, type: "write" }],
    ["another argument", { ...sent, arguments: ["n = 1", 1] }],
    ["another setting", { ...sent, config: { maxCollectionSize: 51, ignoreErrors: true } }],
    ["a name that is a pattern", { ...sent, mbean: `${C},destinationType=Queue,destinationName=*` }],
    ["a part more", { ...sent, mbean: `${CQ},endpoint=Consumer` }],
    ["another attribute", { ...askClassic.figures(C, "q").body, attribute: ["Name"] }],
    ["a member more", { ...askClassic.figures(C, "q").body, path: "x" }],
    ["a proxied target", { ...askClassic.figures(C, "q").body, target: { url: "x" } }],
  ])("turns away %s", (_what, body) => {
    expect(() => readBody(JSON.stringify(body))).toThrow();
  });
});
