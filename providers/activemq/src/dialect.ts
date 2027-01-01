/**
 * The two products behind one set of calls. A session takes the record of its engine as it opens, and no other module
 * asks which one it serves.
 */
import type { DatabaseOverview } from "@libredb/provider-sdk/calls";
import { browseArtemis } from "./artemis/browse";
import { ARTEMIS_LISTS, artemisAddresses, artemisQueues } from "./artemis/lists";
import { ARTEMIS_COLUMNS } from "./artemis/message";
import { artemisOverview } from "./artemis/panel";
import { addressSource } from "./artemis/source";
import type { JsonObject } from "./answer";
import { browseClassic, messageOfClassic } from "./classic/browse";
import { CLASSIC_LISTS, classicQueues, classicSubscriptions, classicTopics, subscriptionName } from "./classic/lists";
import { CLASSIC_COLUMNS } from "./classic/message";
import { classicOverview } from "./classic/panel";
import { subscriptionSource, topicSource } from "./classic/source";
import type { Command } from "./command";
import { type Opened, openedArtemis, openedClassic } from "./open";
import { type EngineId, type Product, PRODUCTS } from "./product";
import { askArtemis, askClassic, type BridgeRequest } from "./requests";
import type { TypedColumn } from "./rows";
import type { Bridge, Table } from "./table";
import { nameOf } from "./values";

/** An object of the tree by the name that finds it again. */
export interface Listed {
  readonly name: string;
  readonly paused: boolean;
}

/** A kind of the tree: its objects, and the document of one where it has such. */
export interface Kind {
  /** What its objects are called, where a sentence names them. */
  readonly plural: string;
  list(bridge: Bridge): Promise<readonly Listed[]>;
  source?(bridge: Bridge, name: string): Promise<object>;
}

export interface Dialect {
  readonly product: Product;
  readonly opening: { request(): BridgeRequest; read(value: unknown): Opened };
  /** The versions the package was tried with, as a sentence names them. */
  readonly tried: { readonly versions: string; readonly includes: RegExp };
  readonly columns: readonly TypedColumn[];
  readonly kinds: Readonly<Record<string, Kind>>;
  run(bridge: Bridge, command: Command): Promise<Table>;
  overview(bridge: Bridge, version: string): Promise<DatabaseOverview>;
  /** The smallest request that lists queues. */
  queues(broker: string): BridgeRequest;
}

const named = (entries: readonly JsonObject[], member: string, paused: (entry: JsonObject) => boolean = () => false) =>
  entries.map((entry): Listed => ({ name: nameOf(entry[member]), paused: paused(entry) }));

/** A command of the other product, which the reader of commands turned away before. */
const notOffered = ({ name }: Command): Error => new Error(`The command ${name} reached a product that has none.`);

const artemis: Dialect = {
  product: PRODUCTS.artemis,
  opening: { request: askArtemis.open, read: openedArtemis },
  tried: { versions: "2.44.0 and 2.58.0", includes: /^2\.(?:4[4-9]|[5-9][0-9]|[1-9][0-9]{2,})\b/ },
  columns: ARTEMIS_COLUMNS,
  kinds: {
    queue: {
      plural: "queues",
      // The broker's own queues between brokers are in the list of the editor, and no one's to look at from the tree.
      list: async (bridge) =>
        named(
          (await artemisQueues(bridge)).entries.filter(({ internalQueue }) => internalQueue !== "true"),
          "name",
          ({ paused }) => paused === "true",
        ),
    },
    address: {
      plural: "addresses",
      list: async (bridge) => named((await artemisAddresses(bridge)).entries, "name"),
      source: addressSource,
    },
  },
  async run(bridge, command) {
    switch (command.name) {
      case "browse":
        return browseArtemis(bridge, command);
      case "consumers":
        return ARTEMIS_LISTS.consumers(bridge, command.queue);
      case "queues":
      case "addresses":
      case "connections":
        return ARTEMIS_LISTS[command.name](bridge);
      default:
        throw notOffered(command);
    }
  },
  overview: artemisOverview,
  queues: (broker) => askArtemis.queues(broker, 1),
};

const classic: Dialect = {
  product: PRODUCTS.activemq,
  opening: { request: askClassic.open, read: openedClassic },
  tried: { versions: "5.19.13 and 6.4.1", includes: /^(?:5\.19|6\.[0-9]+)\b/ },
  columns: CLASSIC_COLUMNS,
  kinds: {
    queue: {
      plural: "queues",
      list: async (bridge) => named(await classicQueues(bridge), "Name", ({ Paused: paused }) => paused === true),
    },
    topic: {
      plural: "topics",
      list: async (bridge) => named(await classicTopics(bridge), "Name"),
      source: topicSource,
    },
    subscription: {
      plural: "subscriptions",
      list: async (bridge) =>
        (await classicSubscriptions(bridge)).map((each) => ({ name: subscriptionName(each), paused: false })),
      source: subscriptionSource,
    },
  },
  async run(bridge, command) {
    switch (command.name) {
      case "browse":
        return browseClassic(bridge, command);
      case "message":
        return messageOfClassic(bridge, command.queue, command.id);
      case "consumers":
        return CLASSIC_LISTS.consumers(bridge, command.queue);
      case "queues":
      case "topics":
      case "subscriptions":
      case "connections":
        return CLASSIC_LISTS[command.name](bridge);
      default:
        throw notOffered(command);
    }
  },
  overview: classicOverview,
  queues: askClassic.queues,
};

export const DIALECTS: Readonly<Record<EngineId, Dialect>> = Object.freeze({ artemis, activemq: classic });
