/**
 * The closed table of the requests the package may send: GET and HEAD of the admin API, by name. The client takes a
 * request by its name here, and there is no other way to send one, so nothing that creates, changes, deletes, publishes
 * or acknowledges anything can be formed.
 *
 * Every way to a message makes a broker open the topic where no client uses it, after which the server applies what the
 * topic's settings say of old messages and of topics without a client. `opens` marks those requests, and the client
 * sends one only with the proof that opening.ts makes. The others leave a topic as it is.
 *
 * What stands in a path comes from the user's text or from the server's lists, so every name is held to its rule here,
 * right before the path is written.
 */
import { refusedBeforeSend } from "./errors";
import { encoded, isPlaceName, isTopicName, type Topic } from "./names";

interface ReadRequest {
  readonly path: string;
  readonly query?: string;
  /** What it does, for a refusal. */
  readonly does: string;
  readonly opens?: true;
  readonly method?: "HEAD";
  /** A setting. One that nobody made is an answer without a body. */
  readonly setting?: true;
  /** It is answered with a word and not with JSON. */
  readonly inWords?: true;
  /** The one member, a number, that is taken from the answer, which holds what nobody here may see. */
  readonly only?: string;
}

const TOPIC = "persistent/{tenant}/{namespace}/{topic}";
const SETTING = { does: "read the topic's settings", setting: true } as const;
/** The setting of the topic, or else of its namespace, or else of the broker. */
const APPLIED = { ...SETTING, query: "applied=true" } as const;
/** The topic's policy for every cluster, which stands above the namespace's and which the answer above leaves out. */
const GLOBAL = { ...SETTING, query: "isGlobal=true" } as const;

export const PULSAR_READ_REQUESTS = Object.freeze({
  ready: { path: "brokers/ready", does: "ask whether the server is ready", inWords: true },
  version: { path: "brokers/version", does: "read the server's version", inWords: true },
  clusters: { path: "clusters", does: "list clusters" },
  brokers: { path: "brokers", does: "list brokers" },
  leader: { path: "brokers/leaderBroker", does: "read which broker leads" },
  tenants: { path: "tenants", does: "list tenants" },
  namespaces: { path: "namespaces/{tenant}", does: "list the namespaces of the tenant" },
  topics: { path: "persistent/{tenant}/{namespace}", does: "list the topics of the namespace" },
  partitioned: { path: "persistent/{tenant}/{namespace}/partitioned", does: "list the topics of the namespace" },
  scalable: { path: "scalable/{tenant}/{namespace}", does: "list the topics of the namespace" },
  partitions: { path: `${TOPIC}/partitions`, does: "read this topic" },
  "internal-info": { path: `${TOPIC}/internal-info`, does: "read this topic" },
  retention: { path: `${TOPIC}/retention`, ...APPLIED },
  "time-to-live": { path: `${TOPIC}/messageTTL`, ...APPLIED },
  "backlog-quota": { path: `${TOPIC}/backlogQuotaMap`, ...APPLIED },
  inactive: { path: `${TOPIC}/inactiveTopicPolicies`, ...APPLIED },
  "global-retention": { path: `${TOPIC}/retention`, ...GLOBAL },
  "global-time-to-live": { path: `${TOPIC}/messageTTL`, ...GLOBAL },
  "global-backlog-quota": { path: `${TOPIC}/backlogQuotaMap`, ...GLOBAL },
  "global-inactive": { path: `${TOPIC}/inactiveTopicPolicies`, ...GLOBAL },
  "subscription-expiry": {
    path: "namespaces/{tenant}/{namespace}/subscriptionExpirationTime",
    does: "read the namespace's settings",
    setting: true,
  },
  // The settings of the broker that answers, its own secrets among them.
  "broker-settings": {
    path: "brokers/configuration/runtime",
    does: "read the broker's settings",
    only: "subscriptionExpirationTimeMinutes",
  },
  schema: { path: "schemas/{tenant}/{namespace}/{topic}/schema", does: "read the topic's schema" },
  ledgers: { path: `${TOPIC}/internalStats`, does: "read this topic", opens: true },
  stats: {
    path: `${TOPIC}/stats`,
    query: "getPreciseBacklog=false&subscriptionBacklogSize=false",
    does: "read the subscriptions of this topic",
    opens: true,
  },
  "at-time": { path: `${TOPIC}/messageid/{ms}`, does: "read the messages of this topic", opens: true },
  entry: { path: `${TOPIC}/ledger/{ledger}/entry/{entry}`, does: "read the messages of this topic", opens: true },
  "entry-head": {
    path: `${TOPIC}/ledger/{ledger}/entry/{entry}`,
    does: "read the messages of this topic",
    opens: true,
    method: "HEAD",
  },
} satisfies Record<string, ReadRequest>);

export type RequestName = keyof typeof PULSAR_READ_REQUESTS;

export type EntryRequest = {
  readonly name: "entry" | "entry-head";
  readonly topic: Topic;
  readonly ledger: bigint;
  readonly entry: bigint;
};

/** A setting of a topic. */
export type SettingName = "retention" | "time-to-live" | "backlog-quota" | "inactive";

/** A request that needs no topic opened. */
export type QuietRequest =
  | { readonly name: "ready" | "version" | "clusters" | "brokers" | "leader" | "tenants" | "broker-settings" }
  | { readonly name: "namespaces"; readonly tenant: string }
  | {
      readonly name: "topics" | "partitioned" | "scalable" | "subscription-expiry";
      readonly tenant: string;
      readonly namespace: string;
    }
  | {
      readonly name: "partitions" | "internal-info" | SettingName | `global-${SettingName}` | "schema";
      readonly topic: Topic;
    };

/** A request that makes a broker open its topic, and is answered with JSON. */
export type OpeningRequest =
  | { readonly name: "ledgers" | "stats"; readonly topic: Topic }
  | { readonly name: "at-time"; readonly topic: Topic; readonly ms: number };

export type PulsarRequest = QuietRequest | OpeningRequest | EntryRequest;

export const requestOf = (name: RequestName): ReadRequest => PULSAR_READ_REQUESTS[name];

const NOT_A_NAME = "The server cannot be asked for this name over the admin API. Nothing was sent.";

function place(name: string): string {
  if (!isPlaceName(name)) throw refusedBeforeSend(NOT_A_NAME);
  return encoded(name);
}

function topicPart(name: string): string {
  if (!isTopicName(name)) throw refusedBeforeSend(NOT_A_NAME);
  return encoded(name);
}

/** The parts of a request's path that are not written in the table. */
function partsOf(request: PulsarRequest): Readonly<Record<string, string>> {
  const { tenant, namespace, topic } = {
    ...("topic" in request ? request.topic : { topic: undefined, tenant: undefined, namespace: undefined }),
    ...("tenant" in request ? { tenant: request.tenant } : {}),
    ...("namespace" in request ? { namespace: request.namespace } : {}),
  };
  return {
    ...(tenant === undefined ? {} : { tenant: place(tenant) }),
    ...(namespace === undefined ? {} : { namespace: place(namespace) }),
    ...(topic === undefined ? {} : { topic: topicPart(topic) }),
    ...("ms" in request ? { ms: String(request.ms) } : {}),
    ...("entry" in request ? { ledger: String(request.ledger), entry: String(request.entry) } : {}),
  };
}

export interface Target {
  readonly method: "GET" | "HEAD";
  readonly path: string;
  readonly query: string;
}

export function targetOf(request: PulsarRequest): Target {
  const { path, query = "", method = "GET" } = requestOf(request.name);
  const parts = partsOf(request);
  return {
    method,
    path: `/admin/v2/${path.replaceAll(/\{(\w+)\}/g, (_, part: string) => parts[part] as string)}`,
    query,
  };
}
