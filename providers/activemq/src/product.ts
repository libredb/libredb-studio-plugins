/**
 * What is different about the two products in words: names, commands, and what a refusal of each one's web server means.
 * What is different in what is asked and read is in `artemis/` and `classic/`, and dialect.ts holds the two together.
 */
import { ActivemqError } from "./errors";

export type EngineId = "artemis" | "activemq";

export type CommandName =
  "browse" | "message" | "queues" | "addresses" | "topics" | "subscriptions" | "consumers" | "connections";

export interface Product {
  readonly name: string;
  /** Where its bridge answers unless configured otherwise. */
  readonly bridgePath: string;
  /** The other product of the package, which answers the same protocol. */
  readonly other: string;
  readonly commands: readonly CommandName[];
  /** What stands in the place of a command of the other product. */
  readonly instead: Readonly<Partial<Record<CommandName, string>>>;
  /** The most messages one browse shows, and the sentence that says so. */
  readonly mostMessages: number;
  readonly limitForm: string;
  /** Whether a filter is held against the whole queue, and not against its head alone. */
  readonly filterReadsAll: boolean;
  /** What a 403 of its web server means, by the answer's text. */
  forbidden(text: string): ActivemqError;
  /** What is done about an origin the broker does not take. */
  readonly originHelp: string;
  /** Where the broker keeps what its roles may do. */
  readonly roles: string;
}

const WRONG_PASSWORD =
  "The broker refused the user or the password, or this user's role is not one of those its console takes (HAWTIO_ROLES in etc/artemis.profile).";
const NOT_THE_BROKER =
  "The address answers with the status 403 and a page that is not the broker's own. Check Host, Port and what stands in front of the broker.";
const ADDRESS_LIST =
  "The broker's web server refused this address or this user. ActiveMQ Classic answers connections from its own machine alone unless Studio's address stands in InetAccessHandler in conf/jetty/jetty-security.xml (conf/jetty.xml in 5.19). Use an SSH tunnel to that machine, add the address, or sign in as a user of the group admins.";

export const PRODUCTS: Readonly<Record<EngineId, Product>> = Object.freeze({
  artemis: Object.freeze<Product>({
    name: "Apache Artemis",
    bridgePath: "/console/jolokia",
    other: "Apache ActiveMQ Classic",
    commands: ["browse", "queues", "addresses", "consumers", "connections"],
    instead: {
      topics: "Apache Artemis has no topics. Use addresses.",
      subscriptions: "Apache Artemis has no subscriptions of their own. Each is a queue: use queues.",
      message: "Apache Artemis shows a message in browse alone. Use browse <queue> where <filter>.",
    },
    mostMessages: 1_000,
    limitForm: "limit takes a number from 1 to 1,000.",
    filterReadsAll: true,
    forbidden: (text) =>
      text === ""
        ? new ActivemqError("authentication", WRONG_PASSWORD)
        : new ActivemqError("connection", NOT_THE_BROKER),
    originHelp:
      "Write the one it takes into Origin: http:// and the --http-host it was created with, such as http://0.0.0.0. It stands in etc/jolokia-access.xml.",
    roles: "The role needs it in etc/management.xml.",
  }),
  activemq: Object.freeze<Product>({
    name: "Apache ActiveMQ Classic",
    bridgePath: "/api/jolokia",
    other: "Apache Artemis",
    commands: ["browse", "message", "queues", "topics", "subscriptions", "consumers", "connections"],
    instead: { addresses: "Apache ActiveMQ Classic has no addresses. Use queues and topics." },
    mostMessages: 400,
    limitForm: "limit takes a number from 1 to 400, since ActiveMQ Classic shows a browser no more.",
    filterReadsAll: false,
    forbidden: () => new ActivemqError("connection", ADDRESS_LIST),
    originHelp: "Write one of those in its conf/jolokia-access.xml into Origin, such as http://localhost:8161.",
    roles: "What a user may do stands in conf/jolokia-access.xml.",
  }),
});
