/** The lists of Artemis: queues, addresses, consumers and connections, each answered as a JSON text of its own. */
import { type JsonObject, objectOf, objectsOf, parseAnswer } from "../answer";
import { BOUNDS } from "../bounds";
import { valueOf } from "../client";
import { notBridge } from "../errors";
import { askArtemis, type BridgeRequest } from "../requests";
import { type Bridge, column, type Listing, type Table, tableOf } from "../table";
import { figureOf, flagOf, textOf, timeOf, wordOf } from "../values";

export interface Page {
  readonly entries: readonly JsonObject[];
  /** How many there are, of which the entries may be the first. */
  readonly all: number;
}

/** The list inside an answer's `value`, held to the bounds of an answer itself. */
export function pageOf(value: unknown): Page {
  if (typeof value !== "string") throw notBridge();
  const { data, count } = objectOf(parseAnswer(value));
  const entries = objectsOf(data);
  return { entries, all: typeof count === "number" ? Math.max(count, entries.length) : entries.length };
}

/** `["ANYCAST","MULTICAST"]` as `ANYCAST, MULTICAST`. */
const routingTypes = (value: unknown): unknown =>
  textOf(value)
    ?.replace(/[[\]"]/g, "")
    .replaceAll(",", ", ");

const QUEUES: Listing = {
  what: "queues",
  most: BOUNDS.listed,
  columns: [
    column("name", "string", "name", textOf),
    column("address", "string", "address", textOf),
    column("routing_type", "string", "routingType", textOf),
    column("messages", "number", "messageCount", figureOf),
    column("delivering", "number", "deliveringCount", figureOf),
    column("scheduled", "number", "scheduledCount", figureOf),
    column("consumers", "number", "consumerCount", figureOf),
    column("added", "number", "messagesAdded", figureOf),
    column("acknowledged", "number", "messagesAcked", figureOf),
    column("expired", "number", "messagesExpired", figureOf),
    column("killed", "number", "messagesKilled", figureOf),
    column("durable", "boolean", "durable", flagOf),
    column("paused", "boolean", "paused", flagOf),
    column("temporary", "boolean", "temporary", flagOf),
    column("filter", "string", "filter", wordOf),
  ],
};
const ADDRESSES: Listing = {
  what: "addresses",
  most: BOUNDS.listed,
  columns: [
    column("name", "string", "name", textOf),
    column("routing_types", "string", "routingTypes", routingTypes),
    column("queues", "number", "queueCount", figureOf),
    column("messages", "number", "messageCount", figureOf),
    column("size", "number", "addressSize", figureOf),
    column("pages", "number", "numberOfPages", figureOf),
    column("routed", "number", "routedMessageCount", figureOf),
    column("unrouted", "number", "unroutedMessageCount", figureOf),
    column("paused", "boolean", "paused", flagOf),
    column("internal", "boolean", "internal", flagOf),
    column("temporary", "boolean", "temporary", flagOf),
  ],
};
const CONSUMERS: Listing = {
  what: "consumers",
  most: BOUNDS.clients,
  columns: [
    column("queue", "string", "queue", textOf),
    column("client_id", "string", "clientID", wordOf),
    column("user", "string", "user", wordOf),
    column("protocol", "string", "protocol", wordOf),
    column("remote_address", "string", "remoteAddress", wordOf),
    column("filter", "string", "filter", wordOf),
    column("in_transit", "number", "messagesInTransit", figureOf),
    column("delivered", "number", "messagesDelivered", figureOf),
    column("acknowledged", "number", "messagesAcknowledged", figureOf),
    column("last_delivered", "date", "lastDeliveredTime", timeOf),
    column("status", "string", "status", wordOf),
  ],
};
const CONNECTIONS: Listing = {
  what: "connections",
  most: BOUNDS.clients,
  columns: [
    column("client_id", "string", "clientID", wordOf),
    column("remote_address", "string", "remoteAddress", wordOf),
    column("user", "string", "users", wordOf),
    column("protocol", "string", "protocol", wordOf),
    column("sessions", "number", "sessionCount", figureOf),
    column("created", "string", "creationTime", wordOf),
  ],
};

/** One page of a list. */
async function readPage({ ask }: Bridge, request: BridgeRequest): Promise<Page> {
  const [reply] = await ask(request);
  return pageOf(valueOf(reply));
}

// Each list is asked for one entry more than it shows, which tells whether it is cut.
const requests = {
  queues: ({ broker }: Bridge) => askArtemis.queues(broker, QUEUES.most + 1),
  addresses: ({ broker }: Bridge) => askArtemis.addresses(broker, ADDRESSES.most + 1),
};
export const artemisQueues = (bridge: Bridge): Promise<Page> => readPage(bridge, requests.queues(bridge));
export const artemisAddresses = (bridge: Bridge): Promise<Page> => readPage(bridge, requests.addresses(bridge));

async function list(bridge: Bridge, listing: Listing, request: BridgeRequest): Promise<Table> {
  const { entries, all } = await readPage(bridge, request);
  return tableOf(listing, entries, all);
}

export const ARTEMIS_LISTS = Object.freeze({
  queues: (bridge: Bridge) => list(bridge, QUEUES, requests.queues(bridge)),
  addresses: (bridge: Bridge) => list(bridge, ADDRESSES, requests.addresses(bridge)),
  consumers: (bridge: Bridge, queue: string | undefined) =>
    list(bridge, CONSUMERS, askArtemis.consumers(bridge.broker, queue, CONSUMERS.most + 1)),
  connections: (bridge: Bridge) =>
    list(bridge, CONNECTIONS, askArtemis.connections(bridge.broker, CONNECTIONS.most + 1)),
});
