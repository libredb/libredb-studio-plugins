/**
 * The closed table of management API routes Studio calls: every request the provider sends is one of these, built
 * here from typed parts, so a path outside the table, an administrator endpoint among them, cannot be addressed.
 *
 * Every route is a GET but `queue-peek`, the one POST, which hands a queue's first messages out and puts them back: its
 * body is written by the client from a count and a size alone, always with the mode that requeues. Each route carries a
 * fixed label for the error sentences (never a URL or a name), the scope its failure sentences read, a byte cap, the
 * one limiter it takes, and whether it is read for its status alone.
 *
 * Names are percent-encoded once per segment with the RFC 3986 unreserved alphabet, so `/` is `%2F` and a literal
 * `%` is `%25`. A segment equal to `.` or `..` is refused, because URL resolution removes dot segments and encoding
 * leaves `.` as it is; an empty name is refused, except the default exchange `""`, which the management API
 * addresses as `amq.default` in the exchange detail and its two bindings routes.
 *
 * Each listing route of the tree fixes its `sort`. With `enable_queue_totals=true` a sort by `type` or `state` is
 * answered with HTTP 500 where the virtual host holds a quorum queue, measured on 4.2.9 and 4.3.6 and not on 4.4.1, so
 * the Queues page, which asks for the totals, sorts by name and the Streams page, which sorts by type, asks for none.
 * No listing asks for `arguments`, which a queue's declarer controls and which can reach megabytes per queue.
 *
 * The console's reads (`-read` and `-read-all`, `nodes`) have a listing for one virtual host and one for every one the
 * user can list. Where the broker pages a listing the request finishes its query, and only by the parts of
 * `ListingParts`: the page size, for the queues a sort of a closed set, and the part of a name to match, which the
 * broker reads as plain text (`use_regex=false`). The bindings, the policies, the consumers and one virtual host's
 * connections and channels come whole, whatever a query asks, measured on 4.2.9, 4.3.6 and 4.4.1: they are held by the
 * bindings' bounds, and `broker-read.ts` filters, orders and cuts them. The broker matches a name in the columns it
 * was asked for, and answers HTTP 500 where `name` is not one of them. The queues are read with their statistics, since
 * the totals hold no consumers, no rates and no stream's count.
 */
import { configError, dotSegmentRefusal, emptyNameRefusal, type ManagementFailureContext } from "../errors";
import {
  RABBITMQ_ANSWER_BYTES,
  RABBITMQ_BINDINGS_ANSWER_BYTES,
  RABBITMQ_LISTING_PAGE_SIZE,
  RABBITMQ_SMALL_ANSWER_BYTES,
} from "../limits";

export type ManagementRouteId =
  | "whoami"
  | "overview-version"
  | "overview-full"
  | "vhosts"
  | "queues-page"
  | "queues-read"
  | "queues-read-all"
  | "exchanges-read"
  | "exchanges-read-all"
  | "bindings-read"
  | "bindings-read-all"
  | "policies-read"
  | "policies-read-all"
  | "consumers-read"
  | "consumers-read-all"
  | "connections-read"
  | "connections-read-all"
  | "channels-read"
  | "channels-read-all"
  | "nodes"
  | "statistics"
  | "streams-page"
  | "exchanges-page"
  | "queue"
  | "stream-type"
  | "exchange"
  | "queue-bindings"
  | "exchange-bindings-source"
  | "exchange-bindings-destination"
  | "policies"
  | "operator-policies"
  | "alarms"
  | "extensions"
  | "stream-tracking"
  | "queue-check"
  | "feature-flags"
  | "queue-peek";

/** What a read of the queues sorts by, with the query that asks for it: the counts largest first. */
const QUEUE_SORTS = Object.freeze({
  name: [["sort", "name"]],
  messages: [
    ["sort", "messages"],
    ["sort_reverse", "true"],
  ],
  messages_ready: [
    ["sort", "messages_ready"],
    ["sort_reverse", "true"],
  ],
  messages_unacknowledged: [
    ["sort", "messages_unacknowledged"],
    ["sort_reverse", "true"],
  ],
} as const);
export type QueueSort = keyof typeof QUEUE_SORTS;

export function isQueueSort(value: unknown): value is QueueSort {
  return typeof value === "string" && Object.hasOwn(QUEUE_SORTS, value);
}

/** What a console read decides of its listing: the rest of the query is the route's. */
export interface ListingParts {
  /** Of the queues alone. */
  readonly sort?: QueueSort;
  readonly limit: number;
  /** A plain part of the name. */
  readonly name?: string;
}

export interface RouteParts {
  readonly vhost?: string;
  readonly name?: string;
  /** Read by the paged console routes alone, which are not addressed without it. */
  readonly listing?: ListingParts;
}

export interface ManagementRoute {
  readonly id: ManagementRouteId;
  /** GET for every route but "queue-peek". */
  readonly method: "GET" | "POST";
  /** The route's name in an error sentence, such as "the queue listing"; never a URL or a name. */
  readonly label: string;
  readonly scope: ManagementFailureContext["scope"];
  readonly maxResponseBytes: number;
  readonly limiter: "management" | "bindings" | "peek";
  /** True for "stream-tracking" alone: its status is the answer, and its body is discarded. */
  readonly statusOnly: boolean;
}

/** A path segment: fixed text, the virtual host, or the object's name (an exchange name maps "" to amq.default). */
type Segment = string | { readonly part: "vhost" } | { readonly part: "name"; readonly exchange?: true };

interface RouteTemplate extends ManagementRoute {
  readonly segments: readonly Segment[];
  readonly query: readonly (readonly [key: string, value: string])[];
  /** Whether the request's `ListingParts` finish the query. */
  readonly takesListing: boolean;
}

const VHOST = { part: "vhost" } as const;
const NAME = { part: "name" } as const;
const EXCHANGE_NAME = { part: "name", exchange: true } as const;
const PAGE = String(RABBITMQ_LISTING_PAGE_SIZE);

function route(
  id: ManagementRouteId,
  label: string,
  scope: ManagementRoute["scope"],
  maxResponseBytes: number,
  segments: readonly Segment[],
  query: RouteTemplate["query"] = [],
  extra: Partial<Pick<RouteTemplate, "method" | "limiter" | "statusOnly" | "takesListing">> = {},
): RouteTemplate {
  return Object.freeze({
    id,
    method: extra.method ?? "GET",
    label,
    scope,
    maxResponseBytes,
    limiter: extra.limiter ?? "management",
    statusOnly: extra.statusOnly ?? false,
    takesListing: extra.takesListing ?? false,
    segments,
    query,
  });
}

/** A console read the broker pages: the request's `ListingParts` finish its query. */
function pagedRead(
  id: ManagementRouteId,
  label: string,
  scope: "vhost" | "server",
  segments: RouteTemplate["segments"],
  query: RouteTemplate["query"],
): RouteTemplate {
  return route(id, label, scope, RABBITMQ_ANSWER_BYTES, segments, [...query, ["page", "1"]], { takesListing: true });
}

/** A console read the broker sends whole, held as the bindings are. */
function wholeRead(
  id: ManagementRouteId,
  label: string,
  scope: "vhost" | "server",
  segments: RouteTemplate["segments"],
  columns: string,
): RouteTemplate {
  return route(id, label, scope, RABBITMQ_BINDINGS_ANSWER_BYTES, segments, [["columns", columns]], {
    limiter: "bindings",
  });
}

const EXCHANGE_READ_QUERY: RouteTemplate["query"] = [
  ["columns", "vhost,name,type,durable,internal,policy"],
  ["sort", "name"],
];
const BINDING_READ_COLUMNS = "vhost,source,destination,destination_type,routing_key,arguments";
const CONSUMER_READ_COLUMNS =
  "queue.vhost,queue.name,channel_details.connection_name,channel_details.number,channel_details.user,channel_details.peer_host,channel_details.peer_port,prefetch_count,ack_required,active";
const CONNECTION_READ_COLUMNS = "name,user_provided_name,user,vhost,peer_host,peer_port,state,channels";
const CHANNEL_READ_COLUMNS =
  "name,connection_details.name,number,vhost,user,messages_unacknowledged,prefetch_count,consumer_count,state";

/** The console's queue read: the statistics' figures, a rate alone of each operation's. */
const QUEUE_READ_QUERY: RouteTemplate["query"] = [
  [
    "columns",
    "vhost,name,type,state,messages,messages_ready,messages_unacknowledged,consumers,consumer_capacity,message_bytes,message_stats.publish_details.rate,message_stats.deliver_get_details.rate,message_stats.ack_details.rate",
  ],
];

const TEMPLATES: Readonly<Record<ManagementRouteId, RouteTemplate>> = Object.freeze({
  whoami: route("whoami", "the user check", "whoami", RABBITMQ_SMALL_ANSWER_BYTES, ["whoami"]),
  "overview-version": route(
    "overview-version",
    "the version check",
    "server",
    RABBITMQ_SMALL_ANSWER_BYTES,
    ["overview"],
    [["columns", "rabbitmq_version,product_name"]],
  ),
  // management_version, never cluster_name, which names the cluster to a reader of the overview.
  "overview-full": route(
    "overview-full",
    "the overview",
    "server",
    RABBITMQ_SMALL_ANSWER_BYTES,
    ["overview"],
    [
      [
        "columns",
        "rabbitmq_version,product_name,management_version,disable_stats,queue_totals,object_totals,message_stats",
      ],
    ],
  ),
  vhosts: route("vhosts", "the virtual host listing", "server", RABBITMQ_ANSWER_BYTES, ["vhosts"]),
  "queues-page": route(
    "queues-page",
    "the queue listing",
    "vhost",
    RABBITMQ_ANSWER_BYTES,
    ["queues", VHOST],
    [
      ["disable_stats", "true"],
      ["enable_queue_totals", "true"],
      ["page", "1"],
      ["page_size", PAGE],
      ["sort", "name"],
      ["columns", "name,type,state,messages,messages_ready,messages_unacknowledged"],
    ],
  ),
  "queues-read": pagedRead("queues-read", "the queue listing", "vhost", ["queues", VHOST], QUEUE_READ_QUERY),
  "queues-read-all": pagedRead("queues-read-all", "the queue listing", "server", ["queues"], QUEUE_READ_QUERY),
  "exchanges-read": pagedRead(
    "exchanges-read",
    "the exchange listing",
    "vhost",
    ["exchanges", VHOST],
    EXCHANGE_READ_QUERY,
  ),
  "exchanges-read-all": pagedRead(
    "exchanges-read-all",
    "the exchange listing",
    "server",
    ["exchanges"],
    EXCHANGE_READ_QUERY,
  ),
  "bindings-read": wholeRead(
    "bindings-read",
    "the binding listing",
    "vhost",
    ["bindings", VHOST],
    BINDING_READ_COLUMNS,
  ),
  "bindings-read-all": wholeRead(
    "bindings-read-all",
    "the binding listing",
    "server",
    ["bindings"],
    BINDING_READ_COLUMNS,
  ),
  "policies-read": route("policies-read", "the policies", "vhost", RABBITMQ_ANSWER_BYTES, ["policies", VHOST]),
  "policies-read-all": route("policies-read-all", "the policies", "server", RABBITMQ_ANSWER_BYTES, ["policies"]),
  "consumers-read": wholeRead(
    "consumers-read",
    "the consumer listing",
    "vhost",
    ["consumers", VHOST],
    CONSUMER_READ_COLUMNS,
  ),
  "consumers-read-all": wholeRead(
    "consumers-read-all",
    "the consumer listing",
    "server",
    ["consumers"],
    CONSUMER_READ_COLUMNS,
  ),
  "connections-read": wholeRead(
    "connections-read",
    "the connection listing",
    "vhost",
    ["vhosts", VHOST, "connections"],
    CONNECTION_READ_COLUMNS,
  ),
  // The connections with the most channels first, which is where a client that leaks channels stands.
  "connections-read-all": pagedRead(
    "connections-read-all",
    "the connection listing",
    "server",
    ["connections"],
    [
      ["columns", CONNECTION_READ_COLUMNS],
      ["sort", "channels"],
      ["sort_reverse", "true"],
    ],
  ),
  "channels-read": wholeRead(
    "channels-read",
    "the channel listing",
    "vhost",
    ["vhosts", VHOST, "channels"],
    CHANNEL_READ_COLUMNS,
  ),
  // The channels that hold the most unacknowledged messages first.
  "channels-read-all": pagedRead(
    "channels-read-all",
    "the channel listing",
    "server",
    ["channels"],
    [
      ["columns", CHANNEL_READ_COLUMNS],
      ["sort", "messages_unacknowledged"],
      ["sort_reverse", "true"],
    ],
  ),
  nodes: route(
    "nodes",
    "the node listing",
    "server",
    RABBITMQ_ANSWER_BYTES,
    ["nodes"],
    [
      [
        "columns",
        "name,running,mem_used,mem_limit,mem_alarm,disk_free,disk_free_limit,disk_free_alarm,fd_used,fd_total,partitions",
      ],
    ],
  ),
  statistics: route(
    "statistics",
    "the statistics check",
    "server",
    RABBITMQ_SMALL_ANSWER_BYTES,
    ["overview"],
    [["columns", "disable_stats"]],
  ),
  // Sorted by type, reversed: streams sort after classic and quorum, so they come first, in descending name order.
  "streams-page": route(
    "streams-page",
    "the stream listing",
    "vhost",
    RABBITMQ_ANSWER_BYTES,
    ["queues", VHOST],
    [
      ["disable_stats", "true"],
      ["page", "1"],
      ["page_size", PAGE],
      ["sort", "type"],
      ["sort_reverse", "true"],
      ["columns", "name,type,state"],
    ],
  ),
  "exchanges-page": route(
    "exchanges-page",
    "the exchange listing",
    "vhost",
    RABBITMQ_ANSWER_BYTES,
    ["exchanges", VHOST],
    [
      ["page", "1"],
      ["page_size", PAGE],
      ["sort", "name"],
      ["columns", "name,type,durable,auto_delete,internal"],
    ],
  ),
  queue: route("queue", "the queue details", "object", RABBITMQ_ANSWER_BYTES, ["queues", VHOST, NAME]),
  // Projected: a stream's arguments are its declarer's and can reach megabytes. Measured on 4.3.6 and 4.2.9, the
  // single-queue route applies columns with and without disable_stats, and still answers online and members.
  "stream-type": route(
    "stream-type",
    "the stream type check",
    "object",
    RABBITMQ_SMALL_ANSWER_BYTES,
    ["queues", VHOST, NAME],
    [
      ["columns", "type,online,members"],
      ["disable_stats", "true"],
    ],
  ),
  exchange: route("exchange", "the exchange details", "object", RABBITMQ_ANSWER_BYTES, [
    "exchanges",
    VHOST,
    EXCHANGE_NAME,
  ]),
  "queue-bindings": route(
    "queue-bindings",
    "the queue bindings",
    "object",
    RABBITMQ_BINDINGS_ANSWER_BYTES,
    ["queues", VHOST, NAME, "bindings"],
    [],
    { limiter: "bindings" },
  ),
  "exchange-bindings-source": route(
    "exchange-bindings-source",
    "the exchange bindings as source",
    "object",
    RABBITMQ_BINDINGS_ANSWER_BYTES,
    ["exchanges", VHOST, EXCHANGE_NAME, "bindings", "source"],
    [],
    { limiter: "bindings" },
  ),
  "exchange-bindings-destination": route(
    "exchange-bindings-destination",
    "the exchange bindings as destination",
    "object",
    RABBITMQ_BINDINGS_ANSWER_BYTES,
    ["exchanges", VHOST, EXCHANGE_NAME, "bindings", "destination"],
    [],
    { limiter: "bindings" },
  ),
  policies: route("policies", "the policies", "vhost", RABBITMQ_ANSWER_BYTES, ["policies", VHOST]),
  "operator-policies": route("operator-policies", "the operator policies", "vhost", RABBITMQ_ANSWER_BYTES, [
    "operator-policies",
    VHOST,
  ]),
  alarms: route("alarms", "the alarm check", "server", RABBITMQ_SMALL_ANSWER_BYTES, ["health", "checks", "alarms"]),
  extensions: route("extensions", "the plugin list", "server", RABBITMQ_SMALL_ANSWER_BYTES, ["extensions"]),
  "stream-tracking": route(
    "stream-tracking",
    "the stream tracking check",
    "object",
    RABBITMQ_SMALL_ANSWER_BYTES,
    ["stream", VHOST, NAME, "tracking"],
    [],
    { statusOnly: true },
  ),
  // What decides whether a queue may be peeked at. Its arguments whole: they say how the queue treats a message put back.
  "queue-check": route(
    "queue-check",
    "the queue check",
    "object",
    RABBITMQ_ANSWER_BYTES,
    ["queues", VHOST, NAME],
    [
      ["columns", "type,state,exclusive,arguments,effective_policy_definition"],
      ["disable_stats", "true"],
    ],
  ),
  "feature-flags": route(
    "feature-flags",
    "the feature flags",
    "server",
    RABBITMQ_SMALL_ANSWER_BYTES,
    ["feature-flags"],
    [["columns", "name,state"]],
  ),
  "queue-peek": route(
    "queue-peek",
    "the peek",
    "peek",
    RABBITMQ_BINDINGS_ANSWER_BYTES,
    ["queues", VHOST, NAME, "get"],
    [],
    { method: "POST", limiter: "peek" },
  ),
});

/** The table as callers read it: no template, so no caller can build a path but through routeTarget. */
export const MANAGEMENT_ROUTES: Readonly<Record<ManagementRouteId, ManagementRoute>> = Object.freeze(
  Object.fromEntries(
    Object.values(TEMPLATES).map((template) => [
      template.id,
      Object.freeze({
        id: template.id,
        method: template.method,
        label: template.label,
        scope: template.scope,
        maxResponseBytes: template.maxResponseBytes,
        limiter: template.limiter,
        statusOnly: template.statusOnly,
      }),
    ]),
  ) as Record<ManagementRouteId, ManagementRoute>,
);

const INVALID_TEXT = "Invalid text: expected well-formed Unicode, so it cannot be percent-encoded";

/**
 * `text` percent-encoded with RFC 3986's unreserved alphabet, as Studio's own HTTP providers encode a path segment:
 * encodeURIComponent already writes upper-case hex and leaves only `!'()*` outside that alphabet unescaped, and it
 * throws URIError on a lone surrogate, which is refused as configuration.
 */
function rfc3986Encode(text: string): string {
  let encoded: string;
  try {
    encoded = encodeURIComponent(text);
  } catch {
    throw configError(INVALID_TEXT);
  }
  return encoded.replace(/[!'()*]/g, (mark) => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`);
}

function nameSegment(value: string | undefined, exchange: boolean): string {
  if (value === undefined || value === "") {
    // The default exchange is the one object with an empty name; the management API calls it amq.default here.
    if (exchange && value === "") return "amq.default";
    throw emptyNameRefusal();
  }
  if (value === "." || value === "..") throw dotSegmentRefusal();
  return rfc3986Encode(value);
}

/** What a request's parts add to a console read's query. */
function listingQuery(id: ManagementRouteId, listing: ListingParts | undefined): RouteTemplate["query"] {
  if (listing === undefined) throw new Error(`The management route ${JSON.stringify(id)} needs its listing parts`);
  return [
    ["page_size", String(listing.limit)],
    ...(listing.sort === undefined ? [] : QUEUE_SORTS[listing.sort]),
    ...(listing.name === undefined
      ? []
      : ([["name", listing.name] as const, ["use_regex", "false"] as const] as const)),
  ];
}

/**
 * The pathname and query of one route: the Path prefix, `/api`, then each segment encoded on its own. Throws before
 * any request for an unknown route id, a dot segment, an empty name, or a console read without its listing parts.
 */
export function routeTarget(
  id: ManagementRouteId,
  parts: RouteParts,
  pathPrefix: string,
): { readonly pathname: string; readonly params: URLSearchParams | undefined } {
  const template = Object.hasOwn(TEMPLATES, id) ? TEMPLATES[id] : undefined;
  if (template === undefined) throw new Error(`No management route ${JSON.stringify(id)}`);
  const segments = template.segments.map((segment) => {
    if (typeof segment === "string") return segment;
    if (segment.part === "vhost") return nameSegment(parts.vhost, false);
    return nameSegment(parts.name, segment.exchange === true);
  });
  const query = [...template.query, ...(template.takesListing ? listingQuery(id, parts.listing) : [])];
  return {
    pathname: `${pathPrefix}/api/${segments.join("/")}`,
    params: query.length === 0 ? undefined : new URLSearchParams(query.map(([k, v]) => [k, v])),
  };
}
