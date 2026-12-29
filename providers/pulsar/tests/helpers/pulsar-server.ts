/**
 * A server on 127.0.0.1 in Pulsar's place. It holds topics with their ledgers, settings and subscriptions, answers the
 * admin API's reads of them as Pulsar does, and records every request by its name, so a test counts those that would
 * make a broker open a topic. A test may put an answer of its own in the place of any.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";

export interface Answer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** An object or a list is sent as JSON, a text and bytes as they are. */
  readonly body?: unknown;
}

export interface Recorded {
  /** The name of the request, or its path where it is none the package may send. */
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** An answer, or a handler that takes the response over, to stall or break it, or lets the server go on by itself. */
export type Handler =
  Answer | ((request: Recorded, response: ServerResponse) => Answer | "stall" | "go-on" | Promise<Answer | "go-on">);

/** An entry's answer: its body, and its headers without `X-Pulsar-`. */
export interface FakeEntry {
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Buffer | string;
  /** Answered in the place of the entry. */
  readonly answer?: Handler;
}

export interface FakeTopic {
  /** The entries by ledger, in the order of the ledgers. */
  ledgers?: readonly (readonly [ledger: string, entries: readonly FakeEntry[]])[];
  partitions?: number;
  retention?: unknown;
  timeToLive?: unknown;
  quotas?: unknown;
  expiry?: unknown;
  inactive?: unknown;
  /** The policies of the topic that hold in every cluster, by the names of their requests. None where it has none. */
  global?: Readonly<Record<string, unknown>>;
  schema?: unknown;
  /** By the names the metadata has them under. */
  cursors?: readonly string[];
  subscriptions?: unknown;
  /** The answer to `messageid/<ms>`. */
  atTime?: (ms: string) => unknown;
}

export interface FakePulsar {
  readonly port: number;
  readonly requests: Recorded[];
  /** Answers by the name of the request, tried before the topics. */
  readonly answers: Map<string, Handler>;
  /** By `tenant/namespace/topic`. */
  readonly topics: Map<string, FakeTopic>;
  readonly sockets: { dialled: number; open: number };
  /** The names of the requests so far, in order. */
  asked(): string[];
  /** The names of those that make a broker open a topic. */
  opened(): string[];
  close(): Promise<void>;
}

const HTML = (status: number): Answer => ({
  status,
  headers: { "content-type": "text/html;charset=iso-8859-1" },
  body: `<html>\n<head>\n<title>Error ${status}</title>\n</head>\n<body>MARKER</body></html>`,
});
/** A page of the web server's, which is what Pulsar answers where its own code was not reached or failed. */
export const page = HTML;
/** A refusal of Pulsar's own. */
export const reason = (status: number, text: string): Answer => ({ status, body: { reason: text } });

export const KEEPS_ALL = { retentionTimeInMinutes: -1, retentionSizeInMB: -1 };
export const NO_QUOTAS = {
  destination_storage: { limit: -1, limitSize: -1, limitTime: -1, policy: "producer_request_hold" },
  message_age: { limit: -1, limitSize: -1, limitTime: -1, policy: "producer_request_hold" },
};

const NAMES: readonly (readonly [name: string, method: string, path: RegExp, opens?: true])[] = [
  ["ready", "GET", /^brokers\/ready$/],
  ["version", "GET", /^brokers\/version$/],
  ["clusters", "GET", /^clusters$/],
  ["brokers", "GET", /^brokers$/],
  ["broker-settings", "GET", /^brokers\/configuration\/runtime$/],
  ["leader", "GET", /^brokers\/leaderBroker$/],
  ["tenants", "GET", /^tenants$/],
  ["namespaces", "GET", /^namespaces\/[^/]+$/],
  ["subscription-expiry", "GET", /^namespaces\/[^/]+\/[^/]+\/subscriptionExpirationTime$/],
  ["topics", "GET", /^persistent\/[^/]+\/[^/]+$/],
  ["partitioned", "GET", /^persistent\/[^/]+\/[^/]+\/partitioned$/],
  ["scalable", "GET", /^scalable\/[^/]+\/[^/]+$/],
  ["schema", "GET", /^schemas\/[^/]+\/[^/]+\/[^/]+\/schema$/],
  ["partitions", "GET", /\/partitions$/],
  ["internal-info", "GET", /\/internal-info$/],
  ["retention", "GET", /\/retention\?applied=true$/],
  ["time-to-live", "GET", /\/messageTTL\?applied=true$/],
  ["backlog-quota", "GET", /\/backlogQuotaMap\?applied=true$/],
  ["inactive", "GET", /\/inactiveTopicPolicies\?applied=true$/],
  ["global-retention", "GET", /\/retention\?isGlobal=true$/],
  ["global-time-to-live", "GET", /\/messageTTL\?isGlobal=true$/],
  ["global-backlog-quota", "GET", /\/backlogQuotaMap\?isGlobal=true$/],
  ["global-inactive", "GET", /\/inactiveTopicPolicies\?isGlobal=true$/],
  ["ledgers", "GET", /\/internalStats$/, true],
  ["stats", "GET", /\/stats\?getPreciseBacklog=false&subscriptionBacklogSize=false$/, true],
  ["at-time", "GET", /\/messageid\/\d+$/, true],
  ["entry", "GET", /\/ledger\/\d+\/entry\/\d+$/, true],
  ["entry-head", "HEAD", /\/ledger\/\d+\/entry\/\d+$/, true],
];
const OPENING = new Set(NAMES.filter(([, , , opens]) => opens).map(([name]) => name));

/** The settings of a broker, among which are the ones it signs in with itself. */
export const brokerSettings = (expiry: unknown = "0"): Answer => ({
  body: {
    clusterName: "standalone",
    brokerClientAuthenticationParameters: "token:SECRET-OF-THE-BROKER",
    subscriptionExpirationTimeMinutes: expiry,
    tlsKeyStorePassword: "SECRET-OF-THE-BROKER",
  },
});

const SERVER: Readonly<Record<string, Handler>> = {
  "broker-settings": brokerSettings(),
  ready: { headers: { "content-type": "text/plain" }, body: "ok" },
  version: { headers: { "content-type": "text/plain" }, body: "5.0.2" },
  clusters: { body: ["standalone"] },
  brokers: { body: ["localhost:8080"] },
  leader: { body: { brokerId: "localhost:8080", serviceUrl: "http://localhost:8080" } },
};

function infoOf(topic: FakeTopic): unknown {
  const ledgers = topic.ledgers ?? [];
  return {
    version: 1,
    creationDate: "2026-12-29T15:30:38.639Z",
    ledgers: ledgers.map(([ledger, { length }], at) => ({
      ledgerId: raw(ledger),
      // The ledger that is written to states neither.
      entries: at === ledgers.length - 1 ? undefined : length,
      size: at === ledgers.length - 1 ? undefined : length * 10,
      timestamp: 1_798_558_243_766,
      isOffloaded: false,
    })),
    cursors: Object.fromEntries((topic.cursors ?? []).map((name) => [name, { version: 1 }])),
  };
}

/** A number with every digit, which a JavaScript one would not have. */
const raw = (digits: string): unknown => (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(digits);

function statsOf(topic: FakeTopic): unknown {
  const ledgers = topic.ledgers ?? [];
  const [last, entries = []] = ledgers.at(-1) ?? ["1", []];
  return {
    currentLedgerEntries: entries.length,
    lastConfirmedEntry: `${last}:${entries.length - 1}`,
    state: "LedgerOpened",
    ledgers: ledgers.map(([ledger, held], at) => ({
      ledgerId: raw(ledger),
      entries: at === ledgers.length - 1 ? 0 : held.length,
      size: 0,
      offloaded: false,
    })),
    cursors: {},
  };
}

/** The topic a partition belongs to by its name, whose number is a 32-bit one without a zero in front, in any digits. */
function parentOf(name: string): string | undefined {
  const [, whole, digits = ""] = /^([\s\S]*)-partition-(\p{Nd}+)$/u.exec(name) ?? [];
  const isAscii = /^\d+$/.test(digits);
  return !isAscii || (String(Number(digits)) === digits && Number(digits) < 2 ** 31) ? whole : undefined;
}

/** What a topic of the server answers. */
function topicAnswer(name: string, path: string, topics: ReadonlyMap<string, FakeTopic>): Handler {
  const [scheme, tenant, namespace, encodedTopic = ""] = (path.split("?")[0] as string).split("/");
  const space = `${decodeURIComponent(tenant ?? "")}/${decodeURIComponent(namespace ?? "")}`;
  const within = [...topics].filter(([each]) => each.startsWith(`${space}/`));
  const known = (body: unknown): Answer => (within.length === 0 ? reason(404, "Namespace does not exist") : { body });
  if (name === "topics") {
    const listed = within.flatMap(([each, { partitions = 0 }]) =>
      partitions === 0 ? [each] : Array.from({ length: partitions }, (_, at) => `${each}-partition-${at}`),
    );
    return known([...new Set(listed)].map((each) => `persistent://${each}`));
  }
  if (name === "partitioned") {
    return known(within.filter(([, { partitions = 0 }]) => partitions > 0).map(([each]) => `persistent://${each}`));
  }
  if (name === "scalable") return known([]);
  const expiries = within.map(([, { expiry }]) => expiry).filter((expiry) => expiry !== undefined);
  if (scheme === "namespaces") return expiries.length === 0 ? { status: 204, body: "" } : { body: expiries[0] };
  const asked = `${space}/${decodeURIComponent(encodedTopic)}`;
  const topic = topics.get(asked);
  const settings = ["retention", "time-to-live", "backlog-quota", "inactive"].includes(name.replace("global-", ""));
  // Asked for before the topic is looked for.
  if (settings && parentOf(asked) !== undefined) {
    return reason(412, "Not allowed to set/get topic policy for a partition");
  }
  if (topic === undefined) {
    if (name === "partitions") return reason(404, "Topic MARKER not found");
    if (name === "internal-info") return page(500);
    if (name === "schema") return reason(404, "Schema not found");
    return reason(404, "Topic MARKER not found");
  }
  switch (name) {
    case "partitions":
      return { body: { partitions: topic.partitions ?? 0, deleted: false } };
    case "internal-info": {
      if ((topic.partitions ?? 0) === 0) return { body: infoOf(topic) };
      const parts = Array.from({ length: topic.partitions ?? 0 }, (_, at) => `${asked}-partition-${at}`);
      const infos = parts.map((each) => [`persistent://${each}`, infoOf(topics.get(each) ?? {})]);
      return { body: { version: 0, partitions: Object.fromEntries(infos) } };
    }
    case "retention":
      return settingAnswer(topic.retention === undefined ? KEEPS_ALL : topic.retention);
    case "time-to-live":
      return settingAnswer(topic.timeToLive === undefined ? 0 : topic.timeToLive);
    case "backlog-quota":
      return settingAnswer(topic.quotas === undefined ? NO_QUOTAS : topic.quotas);
    case "inactive":
      return settingAnswer(topic.inactive ?? { deleteWhileInactive: true });
    case "global-retention":
    case "global-time-to-live":
    case "global-inactive":
      // Unlike a setting that applies, one nobody made is answered with 200 and nothing.
      return { body: topic.global?.[name] ?? "" };
    case "global-backlog-quota":
      return { body: topic.global?.[name] ?? {} };
    case "schema":
      return topic.schema === undefined ? reason(404, "Schema not found") : { body: topic.schema };
    case "ledgers":
      return { body: statsOf(topic) };
    case "stats":
      return { body: { subscriptions: topic.subscriptions ?? {} } };
    case "at-time":
      return { body: topic.atTime?.(path.split("/").at(-1) as string) ?? { ledgerId: -1, entryId: -1 } };
    default:
      return entryAnswer(topic, path);
  }
}

/** A setting as it is, or the empty answer of one that nobody made, which a test writes as null. */
const settingAnswer = (setting: unknown): Handler =>
  typeof setting === "function"
    ? (setting as Handler)
    : setting === null
      ? { status: 204, body: "" }
      : { body: setting };

function entryAnswer(topic: FakeTopic, path: string): Handler {
  const [, ledger, entry] = /\/ledger\/(\d+)\/entry\/(\d+)$/.exec(path) ?? [];
  const entries = topic.ledgers?.find(([id]) => id === ledger)?.[1];
  if (entries === undefined) return reason(404, "Message id not found");
  const found = entries[Number(entry)];
  if (found === undefined) return reason(500, "\n --- \n\nMessage: LastConfirmedEntry is MARKER when reading entry");
  if (found.answer !== undefined) return found.answer;
  const own = { "message-id": `${ledger}:${entry}`, "publish-time": "2026-12-29T14:47:17.238Z", ...found.headers };
  return {
    headers: Object.fromEntries(Object.entries(own).map(([name, value]) => [`X-Pulsar-${name}`, value])),
    body: found.body ?? Buffer.alloc(0),
  };
}

export interface FakeOptions {
  readonly topics?: Readonly<Record<string, FakeTopic>>;
  readonly answers?: Readonly<Record<string, Handler>>;
  readonly tls?: { readonly cert: string; readonly key: string; readonly ca?: string; readonly requestCert?: boolean };
  /** Told of each TLS socket that connects. */
  readonly onSecure?: (socket: TLSSocket) => void;
  /** Answers every request in the place of the server. */
  readonly every?: Handler;
  /** Each answer waits this long. */
  readonly delayMs?: number;
}

export async function fakePulsar(options: FakeOptions = {}): Promise<FakePulsar> {
  const requests: Recorded[] = [];
  const topics = new Map(Object.entries(options.topics ?? {}));
  const answers = new Map<string, Handler>(Object.entries(options.answers ?? {}));
  const places = (): string[] => [...topics.keys()].map((each) => each.split("/").slice(0, 2).join("/"));

  const byItself = (name: string, path: string): Handler => {
    if (Object.hasOwn(SERVER, name)) return SERVER[name] as Handler;
    if (name === "tenants") return { body: [...new Set(places().map((each) => each.split("/")[0]))] };
    if (name === "namespaces") {
      const tenant = decodeURIComponent(path.split("/")[1] as string);
      const own = [...new Set(places().filter((each) => each.startsWith(`${tenant}/`)))];
      return own.length === 0 ? reason(404, "Tenant not found") : { body: own };
    }
    return name.includes("/")
      ? page(404)
      : topicAnswer(name, name === "schema" ? path.replace("schemas", "x") : path, topics);
  };

  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const { method = "", url = "" } = incoming;
    const path = url.replace(/^\/admin\/v2\//, "");
    const [name] = NAMES.find(([, verb, pattern]) => verb === method && pattern.test(path)) ?? [`${method} ${url}/`];
    const recorded: Recorded = { name, method, path: url, headers: incoming.headers as Recorded["headers"] };
    requests.push(recorded);
    if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    let answer: unknown = options.every ?? answers.get(name) ?? "go-on";
    if (typeof answer === "function") answer = await (answer as (...of: unknown[]) => unknown)(recorded, response);
    if (answer === "go-on") answer = byItself(name, path);
    if (typeof answer === "function") answer = await (answer as (...of: unknown[]) => unknown)(recorded, response);
    if (answer === "stall") return;
    const { status = 200, headers = {}, body = {} } = answer as Answer;
    const bytes = Buffer.isBuffer(body) || typeof body === "string" ? body : JSON.stringify(body);
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(method === "HEAD" ? undefined : bytes);
  };
  const server: Server =
    options.tls === undefined
      ? createServer({ maxHeaderSize: 131_072 }, listener)
      : createTlsServer({ ...options.tls, rejectUnauthorized: false }, listener);
  server.keepAliveTimeout = 200_000;
  if (options.onSecure !== undefined) server.on("secureConnection", options.onSecure);
  const sockets = { dialled: 0, open: 0 };
  server.on("connection", (socket) => {
    sockets.dialled += 1;
    sockets.open += 1;
    socket.once("close", () => {
      sockets.open -= 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    answers,
    topics,
    sockets,
    asked: () => requests.map(({ name }) => name),
    opened: () => requests.map(({ name }) => name).filter((name) => OPENING.has(name)),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** Entries of one text message each. */
export const texts = (count: number, of: (at: number) => string = (at) => `m${at}`): FakeEntry[] =>
  Array.from({ length: count }, (_, at) => ({ body: of(at) }));
