/**
 * The management API client on the SDK's text transport, GETs and one POST, the peek: one transport per session, every
 * socket dialled through the lookup the open's egress service answered, every request built by `routes.ts`, one permit
 * of the route's limiter per request, a deadline on every one, the route's byte cap, then the JSON parse, the depth
 * check and the route's typed decoder. Every failure leaves as an error built by `errors.ts`; nothing the broker wrote is quoted.
 *
 * The transport's failures are the package's own (`managementFailures`): a refusal is an own configuration error, and
 * a request that did not complete a `RabbitMQTransportFailure` carrying the SDK's kind, whether the answer had begun,
 * and the SDK's sentence unchanged, whose bracketed tail names the runtime's code, so every classification of
 * `errors.ts` reads what it read on Studio's own transport. A refusal of the egress service, thrown when the transport
 * is built or handed to a socket, leaves as the very object.
 *
 * The deadline: with a caller's `signal` (a stream read's run signal) the client uses that signal alone and an abort
 * rejects with its reason as given, for the read to classify; without one it builds the per-GET deadline,
 * `min(queryTimeout, 15 s)`, from the injected factory, joined with the session's lifetime and with `within` when the
 * caller passes one (the call's own signal). The deadline covers the wait for a permit, so one slow broker cannot hold
 * the process's permits past it.
 *
 * The peek alone is not cut by its caller once it is sent. A quorum queue counts a peek whose client went away as a
 * failed delivery and drops a message past its delivery limit, a limit of 0 at the first one, while a peek answered
 * whole counts nothing for the most Studio asks for (measured on 4.3.6 and 4.4.1; `RABBITMQ_PEEK_MAX_ROWS` says why no
 * more). So a Stop, the deadline and the close end the caller's wait alone: the request runs on under a time of its own
 * (`RABBITMQ_PEEK_ANSWER_MS`), holding a permit only peeks take, and a closed client closes its transport after it. That
 * time is the one cut left, for a broker that does not answer.
 *
 * The decoders keep only the fields Studio shows and refuse an answer whose fields have the wrong type or whose counts
 * are not non-negative whole numbers. The words the broker picks itself, such as a type or a state, are refused past
 * 255 UTF-8 bytes; a name is not, since the broker holds longer ones: an MQTT client's queue is named after its client
 * id and its binding's routing key is its topic, and the management API bounds a queue's name alone. A bindings answer
 * keeps at most 1,000 rows and 1 MiB of projected rows and counts the rest, so a held detail never carries the whole
 * answer.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import {
  endpointUrl,
  type TextResponse,
  type TextTransport,
  type TextTransportOptions,
  type TransportFailureDetail,
  type TransportFailureKind,
  type TransportFailures,
} from "@libredb/provider-sdk/net";
import { quoteUnsafeIntegers } from "@libredb/provider-sdk/values";
import type { ManagementEndpoint } from "../connection-options";
import { egressLookup } from "../egress";
import {
  cancelledError,
  configError,
  type ErrorSite,
  isEgressRefusal,
  isOwnError,
  MANAGEMENT_SLOTS_FULL,
  type ManagementFailureContext,
  managementNotJson,
  managementStatusError,
  managementTimeout,
  managementTooDeep,
  managementTooLarge,
  managementTransportError,
  managementWrongShape,
  peekTooLarge,
  PROVIDER_CLOSED,
  queryError,
  RabbitMQTransportFailure,
  rabbitmqBoundary,
  tlsClientCertificateRefused,
  transportCode,
} from "../errors";
import {
  type DeadlineSignalFactory,
  namedMs,
  RABBITMQ_BINDINGS_KEPT_BYTES,
  RABBITMQ_BINDINGS_LIMITS,
  RABBITMQ_BINDINGS_MAX_ROWS,
  RABBITMQ_MANAGEMENT_LIMITS,
  RABBITMQ_MGMT_REQUEST_DEADLINE_MS,
  RABBITMQ_NAME_MAX_BYTES,
  RABBITMQ_PEEK_ANSWER_MS,
  RABBITMQ_PEEK_LIMITS,
} from "../limits";
import { LimiterFullError, type LimiterTicket, type ProviderLimiter } from "../limiter";
import type { BrokerReadKind } from "../request";
import { nestsTooDeep } from "./depth";
import {
  MANAGEMENT_ROUTES,
  type ManagementRoute,
  type ManagementRouteId,
  type RouteParts,
  routeTarget,
} from "./routes";

/** How the client gets its transport: the SDK's `createTextTransport`, or a test's recording one. */
export type ManagementTransportFactory = (options: TextTransportOptions) => TextTransport;

/**
 * The text transport's failures, as the package's own errors: a refusal before any socket is an own configuration
 * error; a request that did not complete is a `RabbitMQTransportFailure` of the SDK's kind, its sentence unchanged and
 * `truncated` where the answer had begun; a deadline while the socket was still connecting is the unreachable kind,
 * which the client words itself.
 */
const managementFailures: TransportFailures = Object.freeze({
  refusal: (message: string) => configError(message),
  failure: (kind: TransportFailureKind, message: string, detail?: TransportFailureDetail) =>
    new RabbitMQTransportFailure(kind, message, detail?.truncated === true),
  unreachable: (endpoint: string, waitedMs: number) =>
    new RabbitMQTransportFailure(
      "unreachable",
      `No answer from ${endpoint} after ${waitedMs} ms: the socket never connected.`,
    ),
});

/**
 * `client` with one call's bounds as the default of every GET that names no signal of its own: the call's signal as
 * `within` and the time it has left as `deadlineMs`. A GET that names a signal (a stream read's run signal) keeps it
 * alone, as the client reads it.
 */
export function withCallBounds(
  client: ManagementClient,
  bounds: { readonly within: AbortSignal; readonly deadlineMs: number },
): ManagementClient {
  const bounded = (call: GetOptions = {}): GetOptions =>
    call.signal === undefined
      ? { ...call, within: call.within ?? bounds.within, deadlineMs: call.deadlineMs ?? bounds.deadlineMs }
      : call;
  return {
    get: (id, parts, call) => client.get(id, parts, bounded(call)),
    status: (id, parts, call) => client.status(id, parts, bounded(call)),
    peek: (parts, ask, call) => client.peek(parts, ask, call),
    close: () => client.close(),
  };
}

export interface GetOptions {
  /** Used alone when present (a read's run signal): no per-GET deadline is built. */
  readonly signal?: AbortSignal;
  /** Joined with the per-GET deadline: the call's own signal, which aborts at its deadline or when its caller goes. */
  readonly within?: AbortSignal;
  /** The time the call has left, in ms, which shortens the per-GET deadline; absent, the deadline is the client's. */
  readonly deadlineMs?: number;
  /** Which surface asked, for the failure sentences; "browse" when absent. */
  readonly site?: ErrorSite;
}

// ============================================================================
// Decoded answers
// ============================================================================

export interface VersionAnswer {
  /** As the broker sent it; the open checks its shape before it is compared or shown. */
  readonly version: string;
}
/** The overview's totals, of the virtual hosts the user can list; null is a figure the broker did not send. */
export interface OverviewAnswer extends VersionAnswer {
  readonly managementVersion: string | null;
  readonly statisticsOff: boolean;
  readonly messagesReady: number | null;
  readonly messagesUnacknowledged: number | null;
  readonly publishRate: number | null;
  readonly deliverRate: number | null;
  readonly acknowledgeRate: number | null;
  readonly queues: number | null;
  /** The broker's own count for a user with the monitoring or the administrator tag alone. */
  readonly connections: number | null;
}
export interface VhostRow {
  readonly name: string;
}
export interface QueuePageRow {
  readonly name: string;
  readonly type: string;
  readonly state: string | null;
  readonly messages: number | null;
  readonly messagesReady: number | null;
  readonly messagesUnacknowledged: number | null;
}
/** One row of a console read of the broker, by the answer's column; null where the broker said nothing. */
export type BrokerRow = Readonly<Record<string, unknown>>;
export interface StreamPageRow {
  readonly name: string;
  readonly type: string;
  readonly state: string | null;
}
export interface ExchangePageRow {
  readonly name: string;
  readonly type: string;
  readonly durable: boolean;
  readonly autoDelete: boolean;
  readonly internal: boolean;
}
export interface PageAnswer<Row> {
  /** Every row the virtual host holds of what the route lists, not only this page's. */
  readonly filteredCount: number;
  readonly items: readonly Row[];
}
export interface ConsumerRow {
  readonly exclusive: boolean | null;
  readonly ackRequired: boolean | null;
  readonly prefetchCount: number | null;
  readonly active: boolean | null;
  readonly activityStatus: string | null;
  readonly consumerTimeout: number | null;
  /**
   * Who holds the queue's messages: null where the broker does not describe the consumer's channel, as 4.2.9 and 4.3.6
   * do not for an AMQP 1.0 client. A channel of 0 is a client whose protocol has none.
   */
  readonly user: string | null;
  readonly connection: string | null;
  readonly peerHost: string | null;
  readonly peerPort: number | null;
  readonly channel: number | null;
}
export interface QueueDetail {
  readonly type: string;
  readonly durable: boolean;
  readonly autoDelete: boolean;
  /** Null where the broker publishes totals in place of statistics (`management.disable_stats`). */
  readonly exclusive: boolean | null;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly policy: string | null;
  readonly operatorPolicy: string | null;
  readonly effectivePolicyDefinition: Readonly<Record<string, unknown>>;
  readonly deliveryLimit: number | "unlimited" | null;
  readonly state: string | null;
  readonly messages: number | null;
  readonly messagesReady: number | null;
  readonly messagesUnacknowledged: number | null;
  readonly consumers: number | null;
  /** The share of the time the queue could hand a message to a consumer at once, 0 to 1. */
  readonly consumerCapacity: number | null;
  /** Messages per second on AMQP 0-9-1 channels, the one place the broker counts them; null where it counted none. */
  readonly publishRate: number | null;
  readonly deliverRate: number | null;
  readonly acknowledgeRate: number | null;
  readonly memory: number | null;
  readonly messageBytes: number | null;
  /** Messages a quorum queue holds for its dead-letter exchange to confirm. */
  readonly messagesDlx: number | null;
  readonly messagesDelayed: number | null;
  /** Null where the broker sent no list, or an empty one with no count: neither says whether there are consumers. */
  readonly consumerDetails: readonly ConsumerRow[] | null;
  /** Node names: shown in the detail part only, never to a model. */
  readonly node: string | null;
  readonly leader: string | null;
  readonly members: readonly string[];
  readonly online: readonly string[];
}
export interface StreamTypeAnswer {
  readonly type: string;
  readonly online: readonly string[];
  readonly members: readonly string[];
}
export interface ExchangeDetail {
  readonly type: string;
  readonly durable: boolean;
  readonly autoDelete: boolean;
  readonly internal: boolean;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly policy: string | null;
}
export interface BindingRow {
  readonly source: string;
  readonly destination: string;
  readonly destinationType: string;
  readonly routingKey: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}
export interface BindingsAnswer {
  readonly rows: readonly BindingRow[];
  /** Every row the broker answered, kept or not. */
  readonly total: number;
}
export interface PolicyRow {
  readonly name: string;
  readonly pattern: string;
  readonly applyTo: string;
  readonly definition: Readonly<Record<string, unknown>>;
  readonly priority: number;
}
export interface AlarmsAnswer {
  readonly active: boolean;
}
export interface ExtensionsAnswer {
  /** Whether the broker's UI extensions list stream.js, which the rabbitmq_stream_management plugin adds. */
  readonly streamManagement: boolean;
}

export interface UserAnswer {
  /** Whether the user has a tag to which the broker lists every user's connections, channels and consumers. */
  readonly monitoring: boolean;
}
export interface StatisticsAnswer {
  /** True where the broker collects or shows no statistics, whatever its other answers leave out. */
  readonly off: boolean;
}

/** Decoded answer per JSON route. */
export interface RouteAnswers {
  whoami: UserAnswer;
  "overview-version": VersionAnswer;
  "overview-full": OverviewAnswer;
  vhosts: readonly VhostRow[];
  "queues-page": PageAnswer<QueuePageRow>;
  "queues-read": PageAnswer<BrokerRow>;
  "queues-read-all": PageAnswer<BrokerRow>;
  "exchanges-read": PageAnswer<BrokerRow>;
  "exchanges-read-all": PageAnswer<BrokerRow>;
  "bindings-read": readonly BrokerRow[];
  "bindings-read-all": readonly BrokerRow[];
  "policies-read": readonly BrokerRow[];
  "policies-read-all": readonly BrokerRow[];
  "consumers-read": readonly BrokerRow[];
  "consumers-read-all": readonly BrokerRow[];
  "connections-read": readonly BrokerRow[];
  "connections-read-all": PageAnswer<BrokerRow>;
  "channels-read": readonly BrokerRow[];
  "channels-read-all": PageAnswer<BrokerRow>;
  nodes: readonly BrokerRow[];
  statistics: StatisticsAnswer;
  "streams-page": PageAnswer<StreamPageRow>;
  "exchanges-page": PageAnswer<ExchangePageRow>;
  queue: QueueDetail;
  "stream-type": StreamTypeAnswer;
  exchange: ExchangeDetail;
  "queue-bindings": BindingsAnswer;
  "exchange-bindings-source": BindingsAnswer;
  "exchange-bindings-destination": BindingsAnswer;
  policies: readonly PolicyRow[];
  "operator-policies": readonly PolicyRow[];
  alarms: AlarmsAnswer;
  extensions: ExtensionsAnswer;
  "queue-check": QueueCheck;
  "feature-flags": readonly FeatureFlag[];
}

/** What a queue's check says of a message put back into it. */
export interface QueueCheck {
  readonly type: string;
  readonly state: string | null;
  readonly exclusive: boolean | null;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly effectivePolicyDefinition: Readonly<Record<string, unknown>>;
}
export interface FeatureFlag {
  readonly name: string;
  readonly state: string;
}

/** What a peek asks for: how many messages, and at most how many bytes of each body. */
export interface PeekAsk {
  readonly count: number;
  readonly truncate: number;
}
export interface PeekOptions {
  readonly signal: AbortSignal;
  readonly site: ErrorSite;
  /** Called as the POST is sent, from when on `signal` no longer stops it. */
  readonly onSent: () => void;
}
/** One message a peek handed out, as the broker wrote it. */
export interface PeekedMessage {
  readonly exchange: string;
  readonly routingKey: string;
  readonly redelivered: boolean;
  /** The messages still ready behind this one. */
  readonly behind: number;
  /** Seconds since the epoch. */
  readonly timestamp: bigint | null;
  readonly headers: Readonly<Record<string, unknown>>;
  /** Every property the publisher set, `headers` and `timestamp` among them. */
  readonly properties: Readonly<Record<string, unknown>>;
  /** The body's first bytes, as many as were asked for. */
  readonly body: Uint8Array;
  readonly bodySize: number;
}

/** The routes `get` reads: neither the one read for its status nor the POST. */
type JsonRouteId = Exclude<ManagementRouteId, "stream-tracking" | "queue-peek">;

// ============================================================================
// Field readers: each throws WrongShape, which the client turns into the shape sentence
// ============================================================================

class WrongShape extends Error {}
const wrong = (): never => {
  throw new WrongShape();
};

type Json = Readonly<Record<string, unknown>>;

function object(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : wrong();
}
function array(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : wrong();
}
function text(value: unknown): string {
  return typeof value === "string" && Buffer.byteLength(value) <= RABBITMQ_NAME_MAX_BYTES ? value : wrong();
}
function optionalText(value: unknown): string | null {
  return value === undefined || value === null ? null : text(value);
}
function flag(value: unknown): boolean {
  return typeof value === "boolean" ? value : wrong();
}
function optionalFlag(value: unknown): boolean | null {
  return value === undefined || value === null ? null : flag(value);
}
function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : wrong();
}
function optionalCount(value: unknown): number | null {
  return value === undefined ? null : count(value);
}
function integer(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : wrong();
}
/** A quorum queue's delivery limit: a negative one arrives as the text "unlimited". */
function optionalLimit(value: unknown): number | "unlimited" | null {
  if (value === undefined || value === null) return null;
  return value === "unlimited" ? value : integer(value);
}
/** A policy's priority, which the broker takes with a fraction. */
function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : wrong();
}
function optionalObject(value: unknown): Json {
  return value === undefined || value === null ? {} : object(value);
}
function optionalMeasure(value: unknown): number | null {
  if (value === undefined) return null;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : wrong();
}
/** An object the broker leaves out or sends empty where it has nothing to say: `{}` as measured, or an empty list. */
function optionalDetails(value: unknown): Json {
  return Array.isArray(value) && value.length === 0 ? {} : optionalObject(value);
}
/** A value the broker writes as the text "undefined" where it has none: a shovel's peer, a timeout switched off. */
function defined(value: unknown): unknown {
  return value === "undefined" ? undefined : value;
}
/** The rate of one operation in a queue's `message_stats`. */
function rate(stats: Json, operation: string): number | null {
  return optionalMeasure(optionalDetails(stats[operation]).rate);
}
function names(value: unknown): readonly string[] {
  return value === undefined || value === null ? [] : array(value).map(text);
}
/** A name, or a long string such as a version: bounded by the route's byte cap alone. */
function longText(value: unknown): string {
  return typeof value === "string" ? value : wrong();
}
function optionalLongText(value: unknown): string | null {
  return value === undefined || value === null ? null : longText(value);
}

function page<Row>(value: unknown, row: (item: Json) => Row): PageAnswer<Row> {
  const body = object(value);
  return { filteredCount: count(body.filtered_count), items: array(body.items).map((item) => row(object(item))) };
}

function queuePageRow(item: Json): QueuePageRow {
  return {
    name: longText(item.name),
    type: text(item.type),
    state: optionalText(item.state),
    messages: optionalCount(item.messages),
    messagesReady: optionalCount(item.messages_ready),
    messagesUnacknowledged: optionalCount(item.messages_unacknowledged),
  };
}

type BrokerColumn = readonly [column: string, path: string, read: (value: unknown) => unknown];

/** The columns of each console read, in order: its name, where the broker's item holds it, and how it is read. */
const BROKER_COLUMNS: Readonly<Record<BrokerReadKind, readonly BrokerColumn[]>> = {
  queues: [
    ["vhost", "vhost", longText],
    ["name", "name", longText],
    ["type", "type", text],
    ["state", "state", optionalText],
    ["messages", "messages", optionalCount],
    ["messages_ready", "messages_ready", optionalCount],
    ["messages_unacknowledged", "messages_unacknowledged", optionalCount],
    ["consumers", "consumers", optionalCount],
    ["consumer_capacity", "consumer_capacity", optionalMeasure],
    ["message_bytes", "message_bytes", optionalCount],
    ["publish_per_second", "message_stats.publish_details.rate", optionalMeasure],
    // Deliveries to consumers and takes together, as in the queue's detail.
    ["deliver_per_second", "message_stats.deliver_get_details.rate", optionalMeasure],
    ["acknowledge_per_second", "message_stats.ack_details.rate", optionalMeasure],
  ],
  exchanges: [
    ["vhost", "vhost", longText],
    ["name", "name", longText],
    ["type", "type", text],
    ["durable", "durable", flag],
    ["internal", "internal", flag],
    ["policy", "policy", optionalLongText],
  ],
  bindings: [
    ["vhost", "vhost", longText],
    ["source", "source", longText],
    ["destination", "destination", longText],
    ["destination_type", "destination_type", text],
    ["routing_key", "routing_key", longText],
    ["arguments", "arguments", optionalObject],
  ],
  policies: [
    ["vhost", "vhost", longText],
    ["name", "name", longText],
    ["pattern", "pattern", longText],
    ["apply_to", "apply-to", text],
    ["definition", "definition", object],
    ["priority", "priority", finite],
  ],
  // As in a queue's detail, no consumer's tag and no argument, which the client wrote.
  consumers: [
    ["vhost", "queue.vhost", longText],
    ["queue", "queue.name", longText],
    ["user", "channel_details.user", optionalLongText],
    ["connection", "channel_details.connection_name", optionalLongText],
    ["channel", "channel_details.number", optionalCount],
    ["peer_host", "channel_details.peer_host", (value) => optionalText(defined(value))],
    ["peer_port", "channel_details.peer_port", (value) => optionalCount(defined(value))],
    ["prefetch_count", "prefetch_count", optionalCount],
    ["ack_required", "ack_required", optionalFlag],
    ["active", "active", optionalFlag],
  ],
  connections: [
    ["name", "name", longText],
    ["user_provided_name", "user_provided_name", optionalLongText],
    ["user", "user", optionalLongText],
    ["vhost", "vhost", optionalLongText],
    ["peer_host", "peer_host", (value) => optionalText(defined(value))],
    ["peer_port", "peer_port", (value) => optionalCount(defined(value))],
    ["state", "state", optionalText],
    ["channels", "channels", optionalCount],
  ],
  channels: [
    ["connection", "connection_details.name", optionalLongText],
    ["channel", "number", optionalCount],
    ["vhost", "vhost", optionalLongText],
    ["user", "user", optionalLongText],
    ["messages_unacknowledged", "messages_unacknowledged", optionalCount],
    ["prefetch_count", "prefetch_count", optionalCount],
    ["consumers", "consumer_count", optionalCount],
    ["state", "state", optionalText],
  ],
  nodes: [
    ["name", "name", text],
    ["running", "running", flag],
    ["memory_used", "mem_used", optionalCount],
    ["memory_limit", "mem_limit", optionalCount],
    ["memory_alarm", "mem_alarm", optionalFlag],
    ["disk_free", "disk_free", optionalCount],
    ["disk_free_limit", "disk_free_limit", optionalCount],
    ["disk_free_alarm", "disk_free_alarm", optionalFlag],
    ["file_descriptors_used", "fd_used", optionalCount],
    ["file_descriptors_total", "fd_total", optionalCount],
    ["partitions", "partitions", (value) => (value === undefined ? null : names(value))],
  ],
};

/** The columns a console read answers, in order. */
export function brokerReadColumns(kind: BrokerReadKind): readonly string[] {
  return BROKER_COLUMNS[kind].map(([column]) => column);
}

/** What `item` holds at a dotted path, undefined where a part of it is left out. */
function at(item: Json, path: string): unknown {
  const [key = "", ...rest] = path.split(".");
  return rest.length === 0 ? item[key] : at(optionalDetails(item[key]), rest.join("."));
}

function brokerRow(kind: BrokerReadKind): (item: unknown) => BrokerRow {
  const columns = BROKER_COLUMNS[kind];
  return (item) => {
    const raw = object(item);
    return Object.fromEntries(columns.map(([column, path, read]) => [column, read(at(raw, path))]));
  };
}

const pagedRows =
  (kind: BrokerReadKind) =>
  (value: unknown): PageAnswer<BrokerRow> =>
    page(value, brokerRow(kind));
const wholeRows =
  (kind: BrokerReadKind) =>
  (value: unknown): readonly BrokerRow[] =>
    array(value).map(brokerRow(kind));

function bindings(value: unknown): BindingsAnswer {
  const all = array(value);
  const rows: BindingRow[] = [];
  let kept = 0;
  for (const item of all) {
    if (rows.length >= RABBITMQ_BINDINGS_MAX_ROWS) break;
    const raw = object(item);
    const row: BindingRow = {
      source: longText(raw.source),
      destination: longText(raw.destination),
      destinationType: text(raw.destination_type),
      routingKey: longText(raw.routing_key),
      arguments: optionalObject(raw.arguments),
    };
    const bytes = Buffer.byteLength(JSON.stringify(row));
    if (kept + bytes > RABBITMQ_BINDINGS_KEPT_BYTES) break;
    kept += bytes;
    rows.push(row);
  }
  return { rows, total: all.length };
}

function policies(value: unknown): readonly PolicyRow[] {
  return array(value).map((item) => {
    const raw = object(item);
    return {
      name: longText(raw.name),
      pattern: longText(raw.pattern),
      applyTo: text(raw["apply-to"]),
      definition: object(raw.definition),
      priority: finite(raw.priority),
    };
  });
}

/** AMQP timestamp seconds, a number, or its digits where a number could not hold them. */
function seconds(value: unknown): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  return typeof value === "string" && /^-?[0-9]+$/.test(value) ? BigInt(value) : wrong();
}

/** A peek's messages; a body that is not base64 of the size it states, or of what was asked for, is no answer. */
function peekedMessages(value: unknown, truncate: number): readonly PeekedMessage[] {
  return array(value).map((item) => {
    const raw = object(item);
    const properties = optionalDetails(raw.properties);
    const bodySize = count(raw.payload_bytes);
    if (raw.payload_encoding !== "base64") wrong();
    const body = Buffer.from(longText(raw.payload), "base64");
    if (body.length !== Math.min(bodySize, truncate)) wrong();
    return {
      exchange: longText(raw.exchange),
      routingKey: longText(raw.routing_key),
      redelivered: flag(raw.redelivered),
      behind: count(raw.message_count),
      timestamp: properties.timestamp === undefined ? null : seconds(properties.timestamp),
      headers: optionalObject(properties.headers),
      properties,
      body,
      bodySize,
    };
  });
}

const DECODERS: { readonly [R in JsonRouteId]: (value: unknown) => RouteAnswers[R] } = {
  // The user's name is shape-checked and dropped: Studio never lists or quotes it, so no 255-byte rule applies.
  whoami: (value) => {
    const { name, tags } = object(value);
    longText(name);
    return { monitoring: Array.isArray(tags) && tags.some((tag) => tag === "monitoring" || tag === "administrator") };
  },
  "overview-version": (value) => ({ version: longText(object(value).rabbitmq_version) }),
  "overview-full": (value) => {
    const body = object(value);
    const management = body.management_version;
    const messages = optionalDetails(body.queue_totals);
    const objects = optionalDetails(body.object_totals);
    const stats = optionalDetails(body.message_stats);
    return {
      version: longText(body.rabbitmq_version),
      managementVersion: management === undefined ? null : longText(management),
      statisticsOff: flag(body.disable_stats),
      messagesReady: optionalCount(messages.messages_ready),
      messagesUnacknowledged: optionalCount(messages.messages_unacknowledged),
      publishRate: rate(stats, "publish_details"),
      // Deliveries to consumers and takes together, as in the queue's detail.
      deliverRate: rate(stats, "deliver_get_details"),
      acknowledgeRate: rate(stats, "ack_details"),
      queues: optionalCount(objects.queues),
      connections: optionalCount(objects.connections),
    };
  },
  // The answer carries cluster_state, keyed by node name, whatever columns asks: only the name is kept.
  vhosts: (value) => array(value).map((item) => ({ name: longText(object(item).name) })),
  "queues-page": (value) => page(value, queuePageRow),
  "queues-read": pagedRows("queues"),
  "queues-read-all": pagedRows("queues"),
  "exchanges-read": pagedRows("exchanges"),
  "exchanges-read-all": pagedRows("exchanges"),
  "bindings-read": wholeRows("bindings"),
  "bindings-read-all": wholeRows("bindings"),
  "policies-read": wholeRows("policies"),
  "policies-read-all": wholeRows("policies"),
  "consumers-read": wholeRows("consumers"),
  "consumers-read-all": wholeRows("consumers"),
  "connections-read": wholeRows("connections"),
  "connections-read-all": pagedRows("connections"),
  "channels-read": wholeRows("channels"),
  "channels-read-all": pagedRows("channels"),
  nodes: wholeRows("nodes"),
  statistics: (value) => ({ off: flag(object(value).disable_stats) }),
  "streams-page": (value) =>
    page(value, (item) => ({ name: longText(item.name), type: text(item.type), state: optionalText(item.state) })),
  "exchanges-page": (value) =>
    page(value, (item) => ({
      name: longText(item.name),
      type: text(item.type),
      durable: flag(item.durable),
      autoDelete: flag(item.auto_delete),
      internal: flag(item.internal),
    })),
  queue: (value) => {
    const body = object(value);
    const stats = optionalDetails(body.message_stats);
    return {
      type: text(body.type),
      durable: flag(body.durable),
      autoDelete: flag(body.auto_delete),
      exclusive: optionalFlag(body.exclusive),
      arguments: optionalObject(body.arguments),
      policy: optionalLongText(body.policy),
      operatorPolicy: optionalLongText(body.operator_policy),
      effectivePolicyDefinition: optionalObject(body.effective_policy_definition),
      deliveryLimit: optionalLimit(body.delivery_limit),
      state: optionalText(body.state),
      messages: optionalCount(body.messages),
      messagesReady: optionalCount(body.messages_ready),
      messagesUnacknowledged: optionalCount(body.messages_unacknowledged),
      consumers: optionalCount(body.consumers),
      consumerCapacity: optionalMeasure(body.consumer_capacity),
      publishRate: rate(stats, "publish_details"),
      // Deliveries to consumers and takes together, as the broker's own `deliver_get` counts them.
      deliverRate: rate(stats, "deliver_get_details"),
      acknowledgeRate: rate(stats, "ack_details"),
      memory: optionalCount(body.memory),
      messageBytes: optionalCount(body.message_bytes),
      messagesDlx: optionalCount(body.messages_dlx),
      messagesDelayed: optionalCount(body.messages_delayed),
      // Only these of each consumer: its tag and its arguments, which the client wrote, stay with the broker.
      consumerDetails:
        body.consumer_details === undefined ||
        (body.consumers === undefined && array(body.consumer_details).length === 0)
          ? null
          : array(body.consumer_details).map((item) => {
              const raw = object(item);
              const timeout = defined(raw.consumer_timeout);
              const channel = optionalDetails(raw.channel_details);
              return {
                exclusive: optionalFlag(raw.exclusive),
                ackRequired: optionalFlag(raw.ack_required),
                prefetchCount: optionalCount(raw.prefetch_count),
                active: optionalFlag(raw.active),
                activityStatus: optionalText(raw.activity_status),
                consumerTimeout: timeout === undefined || timeout === null ? null : integer(timeout),
                // Neither is held to a name's 255 bytes: a certificate's subject and two host names can pass them.
                user: optionalLongText(channel.user),
                connection: optionalLongText(channel.connection_name),
                peerHost: optionalText(defined(channel.peer_host)),
                peerPort: optionalCount(defined(channel.peer_port)),
                channel: optionalCount(channel.number),
              };
            }),
      node: optionalText(body.node),
      leader: optionalText(body.leader),
      members: names(body.members),
      online: names(body.online),
    };
  },
  "stream-type": (value) => {
    const body = object(value);
    return { type: text(body.type), online: names(body.online), members: names(body.members) };
  },
  exchange: (value) => {
    const body = object(value);
    return {
      type: text(body.type),
      durable: flag(body.durable),
      autoDelete: flag(body.auto_delete),
      internal: flag(body.internal),
      arguments: optionalObject(body.arguments),
      policy: optionalLongText(body.policy),
    };
  },
  "queue-bindings": bindings,
  "exchange-bindings-source": bindings,
  "exchange-bindings-destination": bindings,
  policies,
  "operator-policies": policies,
  // 200 {"status":"ok"} or 503 {"status":"failed", "alarms": [...]}; the alarms name nodes and are not kept.
  alarms: (value) => {
    const status = text(object(value).status);
    return status === "ok" ? { active: false } : status === "failed" ? { active: true } : wrong();
  },
  extensions: (value) => {
    let streamManagement = false;
    for (const entry of array(value)) {
      if (Array.isArray(entry)) continue;
      const script = object(entry).javascript;
      const scripts = script === undefined ? [] : typeof script === "string" ? [script] : array(script).map(text);
      if (scripts.includes("stream.js")) streamManagement = true;
    }
    return { streamManagement };
  },
  "queue-check": (value) => {
    const body = object(value);
    return {
      type: text(body.type),
      state: optionalText(body.state),
      exclusive: optionalFlag(body.exclusive),
      arguments: optionalObject(body.arguments),
      effectivePolicyDefinition: optionalObject(body.effective_policy_definition),
    };
  },
  "feature-flags": (value) =>
    array(value).map((item) => {
      const raw = object(item);
      return { name: text(raw.name), state: text(raw.state) };
    }),
};

/** The table's own entry for an id; an id outside it, a prototype key included, is refused before any request. */
function routeOf(id: ManagementRouteId): ManagementRoute {
  if (!Object.hasOwn(MANAGEMENT_ROUTES, id)) throw new Error(`No management route ${JSON.stringify(id)}`);
  return MANAGEMENT_ROUTES[id];
}

/** The statuses whose body is the answer; any other is mapped by its status. */
const ANSWER_STATUSES: Partial<Record<JsonRouteId, readonly number[]>> = { alarms: [200, 503] };

// ============================================================================
// The client
// ============================================================================

export interface ManagementClient {
  get<R extends JsonRouteId>(id: R, parts: RouteParts, options?: GetOptions): Promise<RouteAnswers[R]>;
  /** Status only, body discarded under the route's cap; refuses every route but "stream-tracking". */
  status(id: "stream-tracking", parts: RouteParts, options?: GetOptions): Promise<number>;
  /** The POST that hands a queue's first messages out and puts them back; `signal` ends the wait, never the request. */
  peek(parts: RouteParts, ask: PeekAsk, options: PeekOptions): Promise<readonly PeekedMessage[]>;
  close(): void;
}

export interface ManagementClientOptions {
  readonly endpoint: ManagementEndpoint;
  readonly transport: ManagementTransportFactory;
  readonly deadlineSignal: DeadlineSignalFactory;
  readonly queryTimeoutMs: number;
  readonly lifetime: AbortSignal;
  /** The open's egress service, through which every socket of the transport resolves the management host. */
  readonly egress: SocketEgress | undefined;
  readonly limiters: Readonly<Record<ManagementRoute["limiter"], ProviderLimiter>>;
}

/**
 * A reset before any answer to whoami, the first GET of a connection, over TLS: how Bun reports a broker refusing
 * Studio's client certificate after a TLS 1.3 handshake, and Node one from another CA (measured on
 * Bun 1.4.2, Node 24.14.0 and Node 26.10.0). A TLS failure the transport names by its code is mapped by
 * `managementTransportError`. A GET to RabbitMQ's AMQPS listener answers HPE_INVALID_CONSTANT, not a reset (measured
 * on 4.3.6 and 4.2.9), so a wrong port keeps its own sentence.
 */
function resetBeforeWhoamiAnswer(error: RabbitMQTransportFailure, context: ManagementFailureContext): boolean {
  return (
    context.scope === "whoami" && error.kind === "network" && !error.truncated && transportCode(error) === "ECONNRESET"
  );
}

export function createManagementClient(options: ManagementClientOptions): ManagementClient {
  const { endpoint, lifetime, limiters } = options;
  const credential = Buffer.from(`${endpoint.username}:${endpoint.password}`, "utf8").toString("base64");
  const egress = options.egress;
  const transport = options.transport({
    origin: endpoint.origin,
    tls: endpoint.tls,
    maxSockets:
      RABBITMQ_MANAGEMENT_LIMITS.perProvider + RABBITMQ_BINDINGS_LIMITS.perProvider + RABBITMQ_PEEK_LIMITS.perProvider,
    headers: { authorization: `Basic ${credential}` },
    requestHeaderNames: ["accept"],
    refusesUpgrade: true,
    reportsUnreachable: true,
    lookup: (host) => egressLookup(egress, host),
    failures: managementFailures,
  });
  const deadlineMs = Math.min(options.queryTimeoutMs, RABBITMQ_MGMT_REQUEST_DEADLINE_MS);
  let closed = false;
  /** The peeks sent and not yet answered, whether or not a caller still waits. */
  const peeking = new Set<Promise<unknown>>();

  const contextOf = (id: ManagementRouteId, parts: RouteParts, call: GetOptions): ManagementFailureContext => ({
    endpoint: endpoint.display,
    route: routeOf(id).label,
    scope: routeOf(id).scope,
    site: call.site ?? "browse",
    ...(parts.vhost === undefined ? {} : { vhost: parts.vhost }),
    ...(parts.name === undefined ? {} : { name: parts.name }),
  });

  const closedError = () =>
    isOwnError(lifetime.reason) ? (lifetime.reason as Error) : cancelledError(PROVIDER_CLOSED);

  /**
   * One request through the route table, its permit and its deadline: the response, or an error from errors.ts. `post`
   * is the peek's, the one request with a body.
   */
  async function send(
    id: ManagementRouteId,
    parts: RouteParts,
    call: GetOptions = {},
    post?: { readonly body: string; readonly onSent: () => void },
  ): Promise<TextResponse> {
    const route = routeOf(id);
    const context = contextOf(id, parts, call);
    if (closed || lifetime.aborted) throw closedError();
    // Refused before any permit or socket: a dot segment, an empty name.
    const target = routeTarget(id, parts, endpoint.pathPrefix);
    let deadline: AbortSignal | undefined;
    let signal: AbortSignal;
    // The call's time left, never below zero, shortens the client's deadline.
    const getDeadlineMs = Math.min(deadlineMs, Math.max(0, call.deadlineMs ?? deadlineMs));
    if (call.signal === undefined) {
      deadline = options.deadlineSignal(getDeadlineMs);
      signal = AbortSignal.any([deadline, lifetime, ...(call.within === undefined ? [] : [call.within])]);
    } else {
      signal = call.signal;
    }

    const failure = (error: unknown): Error => {
      if (lifetime.aborted) return closedError();
      if (call.signal?.aborted === true) return call.signal.reason as Error;
      if (deadline?.aborted === true || call.within?.aborted === true)
        return managementTimeout(context, namedMs(getDeadlineMs) / 1000);
      if (error instanceof LimiterFullError) return queryError(MANAGEMENT_SLOTS_FULL);
      if (error instanceof RabbitMQTransportFailure) {
        if (error.kind === "too-large")
          return post === undefined
            ? managementTooLarge(context, route.maxResponseBytes)
            : queryError(peekTooLarge(route.maxResponseBytes));
        if (endpoint.tls !== null && resetBeforeWhoamiAnswer(error, context)) {
          return tlsClientCertificateRefused(endpoint.display);
        }
        return managementTransportError(error, context);
      }
      // The egress service's refusal from the transport, already worded and naming no address, passes as it is.
      if (isEgressRefusal(error)) return error;
      return rabbitmqBoundary(error, { site: context.site, endpoint: context.endpoint, route: context.route });
    };

    let ticket: LimiterTicket;
    try {
      ticket = await limiters[route.limiter].acquire(signal);
    } catch (error) {
      throw failure(error);
    }
    const request = async (until: AbortSignal): Promise<TextResponse> => {
      try {
        return await transport.request({
          method: route.method,
          url: endpointUrl(endpoint.origin, target.pathname, configError, target.params),
          headers: { accept: "application/json" },
          signal: until,
          maxResponseBytes: route.maxResponseBytes,
          ...(post === undefined ? {} : { body: post.body }),
        });
      } catch (error) {
        throw failure(error);
      } finally {
        ticket.release();
      }
    };
    if (post === undefined) return request(signal);
    // Stopped as its permit was given: the transport would not see it, since the peek runs under no signal of the caller.
    if (signal.aborted) {
      ticket.release();
      throw failure(signal.reason);
    }
    const answer = request(options.deadlineSignal(RABBITMQ_PEEK_ANSWER_MS));
    peeking.add(answer);
    post.onSent();
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(failure(signal.reason)), { once: true });
      answer.then(resolve, reject).finally(() => {
        peeking.delete(answer);
        if (closed && peeking.size === 0) transport.close();
      });
    });
  }

  return {
    async get<R extends JsonRouteId>(id: R, parts: RouteParts, call: GetOptions = {}): Promise<RouteAnswers[R]> {
      if (routeOf(id).statusOnly) throw new Error(`The management route ${id} is read for its status only`);
      if (routeOf(id).method !== "GET") throw new Error(`The management route ${id} is no GET`);
      const response = await send(id, parts, call);
      const context = contextOf(id, parts, call);
      if (!(ANSWER_STATUSES[id] ?? [200]).includes(response.status))
        throw managementStatusError(response.status, response.text, context);
      let body: unknown;
      try {
        body = JSON.parse(response.text);
      } catch {
        throw managementNotJson(context);
      }
      if (nestsTooDeep(body)) throw managementTooDeep(context);
      try {
        return (DECODERS[id] as (value: unknown) => RouteAnswers[R])(body);
      } catch (error) {
        // The decoders throw only WrongShape; anything else is a defect of ours and leaves as itself.
        if (!(error instanceof WrongShape)) throw error;
        throw managementWrongShape(context);
      }
    },
    async status(id, parts, call = {}) {
      if (!routeOf(id).statusOnly) throw new Error(`The management route ${id} is not read for its status`);
      return (await send(id, parts, call)).status;
    },
    async peek(parts, { count: messages, truncate }, call) {
      const id = "queue-peek";
      const context = contextOf(id, parts, call);
      // Requeued always, and base64 always: asked for text, the broker switches to base64 where a cut splits a character.
      const ask = JSON.stringify({ count: messages, ackmode: "ack_requeue_true", encoding: "base64", truncate });
      const response = await send(id, parts, call, { body: ask, onSent: call.onSent });
      if (response.status !== 200) throw managementStatusError(response.status, response.text, context);
      let body: unknown;
      try {
        JSON.parse(response.text);
        // A header's 64-bit number keeps its digits: quoted only once the text parses as sent.
        body = JSON.parse(quoteUnsafeIntegers(response.text));
      } catch {
        throw managementNotJson(context);
      }
      // No depth check: a header nests as deep as its publisher wrote it, and `peek.ts` shows its first levels alone.
      try {
        return peekedMessages(body, truncate);
      } catch (error) {
        if (!(error instanceof WrongShape)) throw error;
        throw managementWrongShape(context);
      }
    },
    close() {
      closed = true;
      if (peeking.size === 0) transport.close();
    },
  };
}
