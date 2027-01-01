/**
 * Prometheus HTTP transport (#1085, section 3.1)
 *
 * The only implementation of the {@link PrometheusTransport} seam, and the only file in the provider
 * allowed to know the wire: the endpoint paths and the exact parameters of every call (4.6 and 6.2), the
 * `Authorization` header and the rules its credentials must pass first (6.1, #1085 S3), the header that
 * names the tenant, the response envelope and every payload member decoded out of it.
 * `tests/unit/seam-guard.test.ts` fails the moment that vocabulary appears in any other module of the
 * package's src/.
 *
 * It sends nothing itself. The request function arrives by injection (`HttpTransportDeps.send`, the session's
 * sender of `send.ts`) and so does the URL builder (`PrometheusEndpoint`), so this file never touches the
 * network or a host name, and every test drives it without replacing a global (3.5). The headers every request
 * carries, the credential among them, are the connection's (`connectionHeaders`): the sender is built with them
 * once, so a request names none of its own, and a credential that cannot become a header is refused before any
 * sender exists.
 *
 * FIVE FACTS from the upstream source at v3.13.3 (`web/api/v1/api.go`) decide the code below:
 *
 * 1. A FAILURE IS CLASSIFIED BY `errorType`, NEVER BY THE HTTP STATUS. The status is not a stable
 *    signal: `canceled` answers 499, `timeout` 503, `execution` 422, and a type with no case of its own
 *    falls through to 500 (`getDefaultErrorCode`).
 * 2. A BODY THAT IS NOT THE ENVELOPE IS NEVER READ AS AN ANSWER. Web-config basic auth answers 401 with
 *    plain text, a proxy answers with an HTML page, and the API's own ready gate (`testReady` in
 *    `web/web.go`, which every API route this client reads passes through) answers 503 with the text
 *    `Service Unavailable` while the server starts up or shuts down. Such a body is never parsed further
 *    and never copied into a message: it is whatever the thing that answered chose to say (#1085 S3). The
 *    message names the path and the status, and offers the sources such an answer can have without
 *    deciding between them.
 * 3. A `limit` THAT CUTS A LIST SHORT SAYS SO, with the warning `results truncated due to limit`, in the
 *    query, series, label names and label values handlers, each of which cuts at the limit itself.
 * 4. THE QUERY HANDLER READS `r.FormValue`, so the expression travels as a form body rather than in a URL
 *    a proxy may log, and with no `time` parameter the server evaluates it at its own now (5.1).
 * 5. THE TARGETS HANDLER AND `exclude_alerts` READ THE URL QUERY (`r.URL.Query()`), so every call other
 *    than the query is a GET with its parameters in the URL.
 */
import { jsonListReader } from "@libredb/provider-sdk/net";
import { PATH_PREFIX_ADVICE } from "./connection-options";
import { sampleMillis } from "./grid";
import { KeptSeries, type ReadSeries } from "./kept-series";
import { giveItems, type ItemsTaker, type ItemsTakers, readObjects } from "./lists-in-parts";
import { PackedHistograms, PackedSamples } from "./packed-points";
import { escapeLabelNameForPath } from "./promql";
import type { InboundParts, InboundResponse, OutboundRequest, SendInParts, SendRequest } from "./send";
import { RequestFailure } from "./transport-failures";
import {
  type CappedList,
  type HealthProbe,
  type NamedCount,
  type PartialList,
  type PrometheusAlert,
  type PrometheusAnswer,
  type PrometheusBuildInfo,
  type PrometheusHealth,
  type PrometheusHistogramPoint,
  type PrometheusMetadataEntry,
  type PrometheusNativeHistogram,
  type PrometheusNotice,
  type PrometheusQueryData,
  type PrometheusQueryOptions,
  type PrometheusRule,
  type PrometheusRuleGroup,
  type PrometheusRuntimeInfo,
  type PrometheusSample,
  type PrometheusTarget,
  type PrometheusTransport,
  PrometheusTransportError,
  type PrometheusTsdbStatus,
  type RuleFilter,
  type TimeWindow,
} from "./transport";

// ============================================================================
// Public surface
// ============================================================================

/**
 * The narrow port every request URL is built through.
 *
 * The connection's options implement it (`prometheusConnection`, #1085 S1) over the SDK's endpoint joiner: the
 * connection's host and port are validated, and the origin and path of every URL it builds are asserted before
 * anything is sent. This file hands it only a fixed
 * path from {@link PATHS} and parameters built with `URLSearchParams`, never a host and never text spliced
 * into a path.
 */
export interface PrometheusEndpoint {
  url(pathname: string, query?: URLSearchParams): URL;
}

/** The two connection fields authentication is built from (6.1). */
export interface PrometheusCredentials {
  readonly user?: string;
  readonly password?: string;
}

export interface HttpTransportDeps {
  /** How a request leaves the process: the session's sender of `send.ts`, built with `connectionHeaders`. */
  readonly send: SendRequest;
  /** The same sender for a query, whose answer is read as it comes. */
  readonly sendInParts: SendInParts;
  readonly endpoint: PrometheusEndpoint;
  /** The deadline of every call that is not a query. A query carries its own (5.2). */
  readonly requestTimeoutMs: number;
  /** Every request's streaming byte cap (#1085 S5). */
  readonly maxResponseBytes: number;
}

/**
 * The response byte cap of #1085 S5, measurement M12 (tests/fixtures/prometheus/README.md, "Measurements").
 *
 * Series and sample caps can only apply after a body is parsed, and `--query.max-samples` defaults to
 * 50,000,000, so one matrix answer can reach gigabytes inside the one Studio process every user shares.
 * The candidate was 32 MiB, and M12 confirms it against the largest answer the live server produced.
 */
export const RESPONSE_BYTE_CAP = 32 * 1024 * 1024;

// ============================================================================
// The wire
// ============================================================================

/**
 * Every endpoint this provider calls, and nothing else (#1085 S9): the read endpoints of #1085 4.6 and 6.2.
 * Each is spelled whole rather than assembled from a prefix, so this table is the complete record of what
 * the provider can reach.
 */
export const PATHS = Object.freeze({
  QUERY: "/api/v1/query",
  // The only label-values path the provider reads. `__name__` is a legacy name, so the escape is the
  // identity, and it still goes through promql.ts, the one builder of a label path (#1085 S4).
  METRIC_NAMES: `/api/v1/label/${escapeLabelNameForPath("__name__")}/values`,
  LABELS: "/api/v1/labels",
  SERIES: "/api/v1/series",
  METADATA: "/api/v1/metadata",
  RULES: "/api/v1/rules",
  SCRAPE_POOLS: "/api/v1/scrape_pools",
  TARGETS: "/api/v1/targets",
  BUILD_INFO: "/api/v1/status/buildinfo",
  RUNTIME_INFO: "/api/v1/status/runtimeinfo",
  FLAGS: "/api/v1/status/flags",
  TSDB: "/api/v1/status/tsdb",
  HEALTHY: "/-/healthy",
  // Asked only when /-/healthy answers 404, the one answer that says the path does not exist there (6.2).
  HEALTH_FALLBACK: "/health",
  READY: "/-/ready",
} as const);

/** Parameter names, exactly as the handlers read them. */
const PARAMS = Object.freeze({
  QUERY: "query",
  TIMEOUT: "timeout",
  LIMIT: "limit",
  // VictoriaMetrics' name for the TSDB status's cut, which it reads in place of `limit`.
  TOP_N: "topN",
  START: "start",
  END: "end",
  MATCH: "match[]",
  METRIC: "metric",
  RULE_GROUP: "rule_group[]",
  FILE: "file[]",
  RULE_NAME: "rule_name[]",
  EXCLUDE_ALERTS: "exclude_alerts",
  STATE: "state",
  SCRAPE_POOL: "scrapePool",
} as const);

/**
 * A listing never carries the live alerts of every alerting rule, which are the bulk of a large server's
 * answer; one rule's alerts are read when its source is (4.3, 4.4).
 */
const EXCLUDE_ALERTS = "true";

/** Dropped targets are never listed, and on Kubernetes they can number in the tens of thousands (4.3). */
const ACTIVE_TARGETS = "active";

/** The metadata answer is keyed by metric family, and one family is all a source reads (4.4). */
const ONE_FAMILY = "1";

/** The envelope every API answer is wrapped in (`Response` in web/api/v1/api.go). */
const ENVELOPE = Object.freeze({
  STATUS: "status",
  DATA: "data",
  ERROR_TYPE: "errorType",
  ERROR: "error",
  WARNINGS: "warnings",
  INFOS: "infos",
} as const);

/** The two values of the envelope's `status`, and the only two that make a body an envelope (fact 2). */
const STATUS_SUCCESS = "success";
const STATUS_ERROR = "error";

/** A query's `data`, and the members of each series in it (`QueryData`, web/api/v1/json_codec.go). */
const RESULT = Object.freeze({
  TYPE: "resultType",
  RESULT: "result",
  METRIC: "metric",
  VALUE: "value",
  VALUES: "values",
  HISTOGRAM: "histogram",
  HISTOGRAMS: "histograms",
} as const);

const RESULT_TYPES = Object.freeze({
  VECTOR: "vector",
  MATRIX: "matrix",
  SCALAR: "scalar",
  STRING: "string",
} as const);

/** A native histogram as `jsonutil.MarshalHistogram` writes it: `buckets` only when it has any. */
const HISTOGRAM_FIELDS = Object.freeze({ COUNT: "count", SUM: "sum", BUCKETS: "buckets" } as const);

/** One metadata entry. The answer around it is keyed by metric family. `unit` may be left out (`metadataEntry`). */
const METADATA_FIELDS = Object.freeze({ TYPE: "type", HELP: "help", UNIT: "unit" } as const);

/**
 * `RuleDiscovery` and `RuleGroup`. `groupNextToken` is never read: no call sends `group_limit`, so the
 * listing is never paginated.
 */
const RULE_GROUP_FIELDS = Object.freeze({
  GROUPS: "groups",
  NAME: "name",
  FILE: "file",
  INTERVAL: "interval",
  LIMIT: "limit",
  EVALUATION_TIME: "evaluationTime",
  LAST_EVALUATION: "lastEvaluation",
  RULES: "rules",
} as const);

/**
 * `AlertingRule` and `RecordingRule`, one list told apart by `type`. `lastError` is omitted while a rule
 * has none, and `alerts` is null when the call excluded them.
 */
const RULE_FIELDS = Object.freeze({
  TYPE: "type",
  NAME: "name",
  QUERY: "query",
  LABELS: "labels",
  HEALTH: "health",
  LAST_ERROR: "lastError",
  EVALUATION_TIME: "evaluationTime",
  LAST_EVALUATION: "lastEvaluation",
  STATE: "state",
  DURATION: "duration",
  KEEP_FIRING_FOR: "keepFiringFor",
  ANNOTATIONS: "annotations",
  ALERTS: "alerts",
} as const);

const RULE_TYPES = Object.freeze({ RECORDING: "recording", ALERTING: "alerting" } as const);

/** `Alert`. `activeAt` is omitted while unset, and `keepFiringSince` is not part of the seam. */
const ALERT_FIELDS = Object.freeze({
  LABELS: "labels",
  ANNOTATIONS: "annotations",
  STATE: "state",
  ACTIVE_AT: "activeAt",
  VALUE: "value",
} as const);

/** `ScrapePoolsDiscovery`. */
const SCRAPE_POOLS_FIELD = "scrapePools";

/** `TargetDiscovery`. */
const TARGETS_FIELDS = Object.freeze({
  ACTIVE: "activeTargets",
  /**
   * Deliberately NOT read. `state=active` makes the server answer it as an empty list, and a dropped
   * target is not listed at all (4.1). Recorded because this file is the record of what the wire carries.
   */
  DROPPED: "droppedTargets",
} as const);

/**
 * `Target`. `globalUrl` is not read: `scrapeUrl` is what a target is identified by (4.1). `scrapeInterval`
 * and `scrapeTimeout` may be left out (`target`).
 */
const TARGET_FIELDS = Object.freeze({
  SCRAPE_POOL: "scrapePool",
  SCRAPE_URL: "scrapeUrl",
  HEALTH: "health",
  LAST_ERROR: "lastError",
  LAST_SCRAPE: "lastScrape",
  LAST_SCRAPE_DURATION: "lastScrapeDuration",
  SCRAPE_INTERVAL: "scrapeInterval",
  SCRAPE_TIMEOUT: "scrapeTimeout",
  LABELS: "labels",
  DISCOVERED_LABELS: "discoveredLabels",
} as const);

/**
 * `PrometheusVersion` and `RuntimeInfo`: the members the monitoring surfaces read (6.2). `serverTime` is
 * the server's own clock, so an uptime measured against it carries no skew between the two hosts.
 */
const BUILD_FIELDS = Object.freeze({ VERSION: "version" } as const);
const RUNTIME_FIELDS = Object.freeze({
  START_TIME: "startTime",
  SERVER_TIME: "serverTime",
  STORAGE_RETENTION: "storageRetention",
} as const);

/**
 * `TSDBStatus` and `HeadStats`. `numLabelPairs`, `memoryInBytesByLabelName` and
 * `seriesCountByLabelValuePair` are not read, and `headStats` may be left out whole (`tsdbStatus`).
 */
const TSDB_FIELDS = Object.freeze({
  HEAD: "headStats",
  NUM_SERIES: "numSeries",
  CHUNK_COUNT: "chunkCount",
  MIN_TIME: "minTime",
  MAX_TIME: "maxTime",
  SERIES_BY_METRIC: "seriesCountByMetricName",
  VALUES_BY_LABEL: "labelValueCountByLabelName",
  NAME: "name",
  VALUE: "value",
} as const);

/**
 * The engine's own sentence when a `limit` cut a list short (fact 3), compared whole. Measurement M8 in
 * tests/fixtures/prometheus/README.md records it verbatim from the live server.
 */
const TRUNCATION_NOTICE = "results truncated due to limit";

const ACCEPT_HEADER = "accept";
const AUTHORIZATION_HEADER = "authorization";
/** The header Mimir and Cortex read the tenant of a request from, as Node writes a header's name. */
const TENANT_HEADER = "x-scope-orgid";
const JSON_MEDIA_TYPE = "application/json";

/** The statuses a refused credential answers with when no envelope says anything else (5.5). */
const UNAUTHORIZED_STATUS = 401;
const FORBIDDEN_STATUS = 403;
/**
 * The status the API's ready gate answers without an envelope while the server starts up or shuts down
 * (fact 2), and the one a proxy answers when no server behind it is ready, so it names neither alone.
 */
const SERVICE_UNAVAILABLE_STATUS = 503;
/**
 * The one liveness answer that says the path does not exist, and so the only one that sends the probe on. Of an API
 * path it says so only beside `GO_NOT_FOUND`.
 */
const NOT_FOUND_STATUS = 404;
/**
 * The whole body Go's own HTTP server answers a path with that no handler stands at: Thanos, Mimir and Cortex for the
 * API paths they leave out, and any of them for every path under a wrong prefix. A proxy written in Go answers a route
 * it does not have in the same words, and nothing behind the address serves the path then either.
 */
const GO_NOT_FOUND = "404 page not found\n";

/** The status VictoriaMetrics refuses a path it does not serve with, beside `unsupportedPathText`. */
const BAD_REQUEST_STATUS = 400;

/**
 * What Mimir and Cortex write, each as the whole plain body, about a request's tenant: one they need and did not get,
 * and one they do not take. Their statuses differ (400, 401 and 422), so the words decide.
 */
const TENANT_MISSING = "no org id";
const TENANT_REFUSALS = ["tenant ID ", "too many tenant IDs "] as const;

const MS_PER_SECOND = 1000;

// ============================================================================
// Credentials
// ============================================================================

/**
 * RFC 7235 section 2.1: `token68 = 1*( ALPHA / DIGIT / "-" / "." / "_" / "~" / "+" / "/" ) *"="`.
 * A space, a comma, a quote or any non-ASCII character would make the header mean something else.
 */
const TOKEN68 = /^[A-Za-z0-9._~+/-]+=*$/;

/**
 * The characters that end or corrupt a header line. A value holding one made `fetch` throw a
 * `TypeError` whose message quotes the whole header, token included (measured on node v26.7.0 and bun
 * 1.4.2, #1085 S3), and such a message would reach the log and the client: so the value is refused here,
 * naming the field, before a header exists.
 */
const HEADER_BREAKING_CHARACTERS: readonly string[] = ["\r", "\n", "\0"];

const USER_FIELD = "user name";
const PASSWORD_FIELD = "password or token";

function credentialError(message: string): PrometheusTransportError {
  return new PrometheusTransportError("credential", message);
}

/** Refuses rather than trims: a credential is sent exactly as entered, or not at all. */
function refuseHeaderBreaking(value: string, field: string): void {
  if (HEADER_BREAKING_CHARACTERS.some((character) => value.includes(character))) {
    throw credentialError(
      `The ${field} contains a line break or a NUL character, which an HTTP header cannot carry. ` +
        "Remove it: credentials are sent exactly as entered and never trimmed.",
    );
  }
}

/**
 * The `Authorization` header these credentials make, or undefined when neither is set (6.1).
 *
 * - User and password: `Basic`, the scheme Grafana Cloud's hosted Prometheus uses (the instance id as
 *   the user, an access-policy token as the password).
 * - Password alone: `Bearer <password>`, the libSQL precedent; the field is labelled "Password or token".
 * - User alone: `Basic` with an empty password, the ClickHouse behaviour.
 * - An empty field is not set: the connection form stores one as "".
 *
 * Every value is checked before a header exists (#1085 S3), and a refusal names the field and never the value,
 * because its message reaches the log and the client.
 */
export function authorizationFor(credentials: PrometheusCredentials): string | undefined {
  const user = credentials.user ?? "";
  const password = credentials.password ?? "";

  if (user === "") {
    if (password === "") return undefined;
    refuseHeaderBreaking(password, PASSWORD_FIELD);
    if (!TOKEN68.test(password)) {
      throw credentialError(
        `The ${PASSWORD_FIELD} holds a character a bearer token cannot carry: only letters, digits and ` +
          "- . _ ~ + / are allowed, with = only at the end. Remove it, or fill in User to send the value as a " +
          "Basic password.",
      );
    }
    return `Bearer ${password}`;
  }

  refuseHeaderBreaking(user, USER_FIELD);
  if (user.includes(":")) {
    throw credentialError(
      `The ${USER_FIELD} contains a colon, which Basic authentication cannot carry: the colon is what ` +
        "separates the user from the password (RFC 7617). Remove it.",
    );
  }
  refuseHeaderBreaking(password, PASSWORD_FIELD);
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}

// ============================================================================
// Reading a document
// ============================================================================

/**
 * A document this client cannot read. The message names the path and what was expected, in this file's
 * own words, and never quotes the document: the server's text is data, not a message (#1085 S7).
 *
 * Every message this file writes names what answered as the server, never as Prometheus: a
 * wire-compatible relative such as VictoriaMetrics answers through this transport too, and
 * "Prometheus answered" would be false there.
 */
function unreadable(path: string, problem: string): PrometheusTransportError {
  return new PrometheusTransportError(
    "protocol",
    `The server answered ${path} with a document this client cannot read: ${problem}`,
  );
}

function asObject(path: string, value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw unreadable(path, `expected an object at ${what}`);
  }
  return value as Record<string, unknown>;
}

function list(path: string, value: unknown, what: string): readonly unknown[] {
  if (!Array.isArray(value)) throw unreadable(path, `expected a list at ${what}`);
  return value;
}

function texts(path: string, value: unknown, what: string): string[] {
  return list(path, value, what).map((entry) => {
    if (typeof entry !== "string") throw unreadable(path, `expected only text in ${what}`);
    return entry;
  });
}

/** An object whose every value is text: a label set, a rule's annotations, the flags. */
function textRecord(path: string, value: unknown, what: string): Record<string, string> {
  const record = asObject(path, value, what);
  if (Object.values(record).some((entry) => typeof entry !== "string")) {
    throw unreadable(path, `expected only text in ${what}`);
  }
  return record as Record<string, string>;
}

/** Typed reads of one object's members, each refusal naming the member and the object. */
interface MemberReader {
  readonly source: Readonly<Record<string, unknown>>;
  text(member: string): string;
  /** Text, or "" where the engine omits the member while it is empty (`omitempty`). */
  optionalText(member: string): string;
  /**
   * Text, or undefined where an engine leaves out a member that only describes the object, which is a
   * fact about that engine rather than a document this client cannot read. Used only for a member an
   * engine was measured to omit; a member that identifies or classifies the object is read with `text`,
   * and one sent with the wrong type is refused either way.
   */
  descriptiveText(member: string): string | undefined;
  number(member: string): number;
  labels(member: string): Record<string, string>;
}

function membersOf(path: string, value: unknown, what: string): MemberReader {
  const source = asObject(path, value, what);
  return {
    source,
    text: (member) => {
      const found = source[member];
      if (typeof found !== "string") throw unreadable(path, `expected text at ${member} in ${what}`);
      return found;
    },
    optionalText: (member) => {
      const found = source[member];
      if (found === undefined) return "";
      if (typeof found !== "string") throw unreadable(path, `expected text or nothing at ${member} in ${what}`);
      return found;
    },
    descriptiveText: (member) => {
      const found = source[member];
      if (found === undefined) return undefined;
      if (typeof found !== "string") throw unreadable(path, `expected text or nothing at ${member} in ${what}`);
      return found;
    },
    number: (member) => {
      const found = source[member];
      if (typeof found !== "number" || !Number.isFinite(found)) {
        throw unreadable(path, `expected a finite number at ${member} in ${what}`);
      }
      return found;
    },
    labels: (member) => textRecord(path, source[member], `${what}'s ${member}`),
  };
}

// ============================================================================
// Reading an answer
// ============================================================================

/** What one answer carried: its `data` member and the notices beside it. */
interface EnvelopeContent {
  readonly data: unknown;
  readonly notices: readonly PrometheusNotice[];
}

/** The envelope, or null when the body is not one: a JSON object whose `status` is `success` or `error` (fact 2). */
function parseEnvelope(body: string | null): Record<string, unknown> | null {
  if (body === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const envelope = parsed as Record<string, unknown>;
  const status = envelope[ENVELOPE.STATUS];
  return status === STATUS_SUCCESS || status === STATUS_ERROR ? envelope : null;
}

/** What an answer is read by beside its envelope: its status, and its body's text as far as it is compared. */
type AnswerText = Pick<InboundResponse, "status" | "body">;

/**
 * An answer's `data` and notices, or the failure it reports. `envelope` is the body's, or null when it is none.
 *
 * A body that is not the envelope stays out of every message (fact 2): it is a refusal of the tenant or of the path
 * where it is known text, a refused credential at any other 401 or 403, and else a protocol failure that names only
 * the path and the status.
 */
function readEnvelope(
  path: string,
  requestedPath: string,
  envelope: Record<string, unknown> | null,
  response: AnswerText,
): EnvelopeContent {
  if (envelope === null) {
    const tenant = tenantRefusal(response);
    if (tenant !== undefined) throw tenant;
    if (response.status === UNAUTHORIZED_STATUS || response.status === FORBIDDEN_STATUS) {
      throw refusedCredentials(path, response.status);
    }
    if (response.status === BAD_REQUEST_STATUS && response.body === unsupportedPathText(requestedPath)) {
      throw unservedPath(
        path,
        response.status,
        " naming that path as unsupported, as VictoriaMetrics answers a Prometheus API path it does not implement",
      );
    }
    if (response.status === NOT_FOUND_STATUS && response.body === GO_NOT_FOUND) {
      throw unservedPath(path, response.status);
    }
    throw notAnApiAnswer(path, response.status);
  }
  if (envelope[ENVELOPE.STATUS] === STATUS_ERROR) throw engineFailure(path, envelope, response.status);
  return { data: envelope[ENVELOPE.DATA], notices: noticesOf(path, envelope) };
}

/**
 * The whole body VictoriaMetrics answers a path it does not serve with, for the path the request was sent to:
 * `unsupported path requested: %q` and a newline (measured on v1.152.0 for `/api/v1/status/runtimeinfo`,
 * `/api/v1/status/flags` and `/api/v1/scrape_pools`, `tests/fixtures/prometheus/victoriametrics-v1.152.0/`).
 * `JSON.stringify` spells Go's `%q` for a path of printable ASCII without a quote or a backslash, which every
 * path this client sends is. The body is compared whole against this text, never searched: a page that only
 * contains the phrase, or that names another path, is not the server's refusal of this request.
 */
function unsupportedPathText(requestedPath: string): string {
  return `unsupported path requested: ${JSON.stringify(requestedPath)}\n`;
}

/**
 * The reads every server of this API serves, so one that is not served puts the connection's own address in question. At
 * any other address this server leaves the read out, as Cortex does with the build information.
 */
const SERVED_BY_ALL: ReadonlySet<string> = new Set([PATHS.QUERY, PATHS.METRIC_NAMES]);

/** What a refusal ends with where the connection's own address is in question, and nothing elsewhere. */
function prefixAdvice(inQuestion: boolean): string {
  return inQuestion ? ` ${PATH_PREFIX_ADVICE}` : "";
}

/**
 * A read answered as a path that is not served: the address was reached, so the connection is not in
 * question and the category is not `protocol`. The message names the API path, as every other message
 * here does, and quotes none of the body, though the body is known text. `how` goes on after the status.
 */
function unservedPath(path: string, status: number, how = ""): PrometheusTransportError {
  return new PrometheusTransportError(
    "unserved",
    `The server does not serve ${path}: it answered HTTP ${status}${how}.${prefixAdvice(SERVED_BY_ALL.has(path))}`,
    { status },
  );
}

/** The refusal of a request's tenant, as the field that settles it, or undefined where the body is none. */
function tenantRefusal({ status, body }: AnswerText): PrometheusTransportError | undefined {
  const text = (body ?? "").trimEnd();
  if (text === TENANT_MISSING) {
    return new PrometheusTransportError("unauthorized", "This server asks for a tenant: write it in Tenant.", {
      status,
    });
  }
  if (!TENANT_REFUSALS.some((opening) => text.startsWith(opening))) return undefined;
  return new PrometheusTransportError(
    "unauthorized",
    "The server refused the tenant. Check Tenant: several joined with | need a server that allows them.",
    { status },
  );
}

/**
 * A body that is not the envelope and not a refused credential, described by what is known: the path,
 * the status, and the sources an answer like it can have, none of them asserted, because the status
 * alone cannot say who answered. A 503 is what Prometheus's own ready gate writes on every API path this
 * client reads while the server starts up and while it shuts down, and also what a proxy answers with no
 * ready server behind it. Any other status can be a proxy's page, a login page, or a server that does not
 * serve the path in words this client does not know; VictoriaMetrics' own words for that and Go's are
 * read apart (`unsupportedPathText`, `GO_NOT_FOUND`).
 */
function notAnApiAnswer(path: string, status: number): PrometheusTransportError {
  const sources =
    status === SERVICE_UNAVAILABLE_STATUS
      ? "Prometheus answers every API path this client reads with this status while it starts up, replaying " +
        "its write-ahead log, and while it shuts down, and so does a proxy in front of it with no ready server " +
        "behind it."
      : "A proxy or a login page in front of the server answers this way, and so does a server that does not " +
        "serve this path.";
  // A 404 page at the build information ends the open, which reads nothing else then.
  const astray = status === NOT_FOUND_STATUS && (path === PATHS.BUILD_INFO || SERVED_BY_ALL.has(path));
  return new PrometheusTransportError(
    "protocol",
    `The server answered ${path} with HTTP ${status} and a body that is not a Prometheus API response. ${sources} ` +
      `The body is not shown.${prefixAdvice(astray)}`,
    { status },
  );
}

/**
 * The failure an error envelope reports, classified by its `errorType` alone (fact 1). The category is
 * the engine's own word, carried verbatim even when this build does not know it, and the message is the
 * engine's own sentence, which is what locates a parse error for the user.
 */
function engineFailure(path: string, envelope: Record<string, unknown>, status: number): PrometheusTransportError {
  const category = envelope[ENVELOPE.ERROR_TYPE];
  const message = envelope[ENVELOPE.ERROR];
  if (typeof category !== "string" || category === "" || typeof message !== "string") {
    return new PrometheusTransportError(
      "protocol",
      `The server answered ${path} with HTTP ${status} and an error document that lacks an errorType or a message`,
      { status },
    );
  }
  return new PrometheusTransportError(category, message, { status });
}

/** A 401 or 403 without an envelope: web-config basic auth, or a proxy, refused the credentials (5.5). */
function refusedCredentials(path: string, status: number): PrometheusTransportError {
  return new PrometheusTransportError(
    "unauthorized",
    `The server refused the credentials for ${path} with HTTP ${status}. Check User and Password or token, ` +
      "or what a proxy in front of the server expects.",
    { status },
  );
}

/** The envelope's `warnings`, then its `infos`, verbatim (5.4). The handler omits a list that is empty. */
function noticesOf(path: string, envelope: Record<string, unknown>): PrometheusNotice[] {
  const warnings = envelope[ENVELOPE.WARNINGS];
  const infos = envelope[ENVELOPE.INFOS];
  return [
    ...(warnings === undefined ? [] : texts(path, warnings, "the warnings")).map((message): PrometheusNotice => ({
      level: "warning",
      message,
    })),
    ...(infos === undefined ? [] : texts(path, infos, "the info notices")).map((message): PrometheusNotice => ({
      level: "info",
      message,
    })),
  ];
}

/** Whether the server said it cut the list at the limit it was asked for (fact 3, M8). */
function truncatedBy(notices: readonly PrometheusNotice[]): boolean {
  return notices.some((notice) => notice.level === "warning" && notice.message === TRUNCATION_NOTICE);
}

/**
 * The mark of a list that came with a warning of anything but its own limit: an answer without what some store behind
 * the server holds. The warning names addresses of that network, so only its being there is told.
 */
function partialBy(notices: readonly PrometheusNotice[]): { readonly partial?: true } {
  const warned = notices.some((notice) => notice.level === "warning" && notice.message !== TRUNCATION_NOTICE);
  return warned ? { partial: true } : {};
}

// ============================================================================
// Decoding into the seam
// ============================================================================

function sample(path: string, value: unknown, what: string): PrometheusSample {
  const pair = list(path, value, what);
  const [at, reading] = pair;
  if (pair.length !== 2 || typeof at !== "number" || !Number.isFinite(at) || typeof reading !== "string") {
    throw unreadable(path, `expected a [time, value] pair at ${what}`);
  }
  return { at, value: reading };
}

function histogramPoint(path: string, value: unknown, what: string): PrometheusHistogramPoint {
  const pair = list(path, value, what);
  const [at, histogram] = pair;
  if (pair.length !== 2 || typeof at !== "number" || !Number.isFinite(at)) {
    throw unreadable(path, `expected a [time, histogram] pair at ${what}`);
  }
  return { at, histogram: nativeHistogram(path, histogram) };
}

function nativeHistogram(path: string, value: unknown): PrometheusNativeHistogram {
  const histogram = membersOf(path, value, "a native histogram");
  const count = histogram.text(HISTOGRAM_FIELDS.COUNT);
  const sum = histogram.text(HISTOGRAM_FIELDS.SUM);
  const buckets = histogram.source[HISTOGRAM_FIELDS.BUCKETS];
  if (buckets === undefined) return { count, sum };
  return {
    count,
    sum,
    buckets: list(path, buckets, "a native histogram's buckets").map((bucket) => histogramBucket(path, bucket)),
  };
}

function histogramBucket(path: string, value: unknown): readonly [number, string, string, string] {
  const bucket = list(path, value, "a histogram bucket");
  const [boundaries, lower, upper, count] = bucket;
  if (
    bucket.length !== 4 ||
    typeof boundaries !== "number" ||
    typeof lower !== "string" ||
    typeof upper !== "string" ||
    typeof count !== "string"
  ) {
    throw unreadable(path, "expected a [boundaries, lower, upper, count] histogram bucket");
  }
  return [boundaries, lower, upper, count];
}

/**
 * One vector entry: exactly one sample, a float `value` or a native `histogram`. The engine writes one of
 * the two and never both (`marshalSampleJSON`), and the seam's vector series holds exactly one point, so an
 * entry with neither or both is refused rather than read as zero points or two.
 */
function vectorSeries(path: string, value: unknown): ReadSeries {
  const entry = membersOf(path, value, "a vector sample");
  const reading = entry.source[RESULT.VALUE];
  const histogram = entry.source[RESULT.HISTOGRAM];
  if ((reading === undefined) === (histogram === undefined)) {
    throw unreadable(path, "expected exactly one of a value and a histogram in a vector sample");
  }
  return {
    labels: entry.labels(RESULT.METRIC),
    samples: reading === undefined ? [] : [sample(path, reading, "a vector sample's value")],
    histograms: histogram === undefined ? [] : [histogramPoint(path, histogram, "a vector sample's histogram")],
    points: 1,
    // A vector has no grid to count: each of its series is a row.
    instants: new Float64Array(0),
    histogramBytes: 0,
  };
}

/** What JSON writes for the cell a histogram point takes the place of. */
const NULL_BYTES = 4;

/** One series' points of one kind as they were read, with their instants in the engine's milliseconds. */
abstract class PointsTaker<Point extends { readonly at: number }> implements ItemsTaker {
  private readonly read: Float64Array[] = [];
  private failure: { readonly error: unknown } | undefined;

  protected constructor(private readonly point: (item: unknown) => Point) {}

  /** Keeps `points`, whose instants are `instants`, or leaves them out once a result cannot show the series. */
  protected abstract keep(points: readonly Point[], instants: Float64Array): void;

  add(items: readonly unknown[]): void {
    if (this.failure !== undefined) return;
    try {
      const points = items.map((item) => this.point(item));
      const instants = new Float64Array(points.length);
      for (const [index, { at }] of points.entries()) instants[index] = sampleMillis(at);
      this.read.push(instants);
      this.keep(points, instants);
    } catch (error) {
      // Told when the series is read, behind what is wrong with its labels, as a list read whole would be.
      this.failure = { error };
    }
  }

  instants(): readonly Float64Array[] {
    if (this.failure !== undefined) throw this.failure.error;
    return this.read;
  }
}

/**
 * A series' float samples. One series alone may hold more than a result has cells: once it has, its values are no
 * longer kept, since no result shows it, and its instants are, since the notices count them.
 */
class SampleTaker extends PointsTaker<PrometheusSample> {
  samples = new PackedSamples();
  /** The instants later than every one before, no more than the distinct ones, and the latest of them. */
  private rising = 0;
  private latest = Number.NEGATIVE_INFINITY;

  constructor(
    path: string,
    private readonly mostCells: number,
  ) {
    super((item) => sample(path, item, "a matrix sample"));
  }

  protected keep(samples: readonly PrometheusSample[], instants: Float64Array): void {
    for (const instant of instants) {
      if (instant <= this.latest) continue;
      this.latest = instant;
      this.rising += 1;
    }
    if (this.rising <= this.mostCells) this.samples.add(samples);
    else this.samples = new PackedSamples();
  }
}

/** A series' histogram points, with the bytes they take in a result: past the most of these none is kept. */
class HistogramTaker extends PointsTaker<PrometheusHistogramPoint> {
  points = new PackedHistograms();
  bytes = 0;

  constructor(
    path: string,
    private readonly mostBytes: number,
  ) {
    super((item) => histogramPoint(path, item, "a matrix histogram"));
  }

  protected keep(points: readonly PrometheusHistogramPoint[]): void {
    const written = points.map(({ histogram }) => Buffer.from(JSON.stringify(histogram)));
    for (const { length } of written) this.bytes += length - NULL_BYTES;
    if (this.bytes <= this.mostBytes) this.points.add(points, written);
    else this.points = new PackedHistograms();
  }
}

/** The lists of a matrix series that are read as their items come. */
function matrixLists(path: string, options: PrometheusQueryOptions): ItemsTakers {
  const { cells, histogramBytes } = options.shows ?? { cells: Infinity, histogramBytes: Infinity };
  return {
    [RESULT.VALUES]: () => new SampleTaker(path, cells),
    [RESULT.HISTOGRAMS]: () => new HistogramTaker(path, histogramBytes),
  };
}

/** One matrix series: `values` and `histograms` are each written only when the series has any. */
function matrixSeries(path: string, value: unknown): ReadSeries {
  const entry = membersOf(path, value, "a matrix series");
  const labels = entry.labels(RESULT.METRIC);
  const readings = entry.source[RESULT.VALUES];
  const histograms = entry.source[RESULT.HISTOGRAMS];
  // Every list under one of the two names has its taker in its place by now, so anything else there is no list.
  if (readings !== undefined && !(readings instanceof SampleTaker)) {
    throw unreadable(path, "expected a list at a matrix series' values");
  }
  const read = [...(readings?.instants() ?? [])];
  if (histograms !== undefined && !(histograms instanceof HistogramTaker)) {
    throw unreadable(path, "expected a list at a matrix series' histograms");
  }
  read.push(...(histograms?.instants() ?? []));
  const instants = joined(read);
  return {
    labels,
    samples: readings?.samples ?? [],
    histograms: histograms?.points ?? [],
    points: instants.length,
    instants,
    histogramBytes: histograms?.bytes ?? 0,
  };
}

function joined(parts: readonly Float64Array[]): Float64Array {
  if (parts.length === 1) return parts[0];
  const all = new Float64Array(parts.reduce((total, part) => total + part.length, 0));
  let filled = 0;
  for (const part of parts) {
    all.set(part, filled);
    filled += part.length;
  }
  return all;
}

/** A vector's or a matrix's series, read one by one with nothing kept past what `options` shows. */
class SeriesReading {
  private readonly kept: KeptSeries;
  private failure: { readonly error: unknown } | undefined;

  constructor(
    private readonly shape: "vector" | "matrix",
    private readonly decode: (element: unknown) => ReadSeries,
    options: Pick<PrometheusQueryOptions, "seriesLimit" | "shows">,
  ) {
    this.kept = new KeptSeries(options);
  }

  add(element: unknown): void {
    if (this.failure !== undefined) return;
    try {
      this.kept.add(this.decode(element));
    } catch (error) {
      this.failure = { error };
    }
  }

  /** @throws The first failure of a series, once the answer is known to be of this type. */
  data(): PrometheusQueryData {
    if (this.failure !== undefined) throw this.failure.error;
    return { shape: this.shape, ...this.kept.read() };
  }
}

/** A scalar or a string, whose `result` is one [time, value] pair: the elements are the two. */
class PairReading {
  private readonly pair: unknown[] = [];

  constructor(private readonly path: string) {}

  add(element: unknown): void {
    // A third one makes it no pair, whatever follows, and a list or an object is no part of one.
    if (this.pair.length < 3) this.pair.push(typeof element === "object" ? null : element);
  }

  data(shape: "scalar" | "string"): PrometheusQueryData {
    return { shape, sample: sample(this.path, this.pair, `a ${shape}`) };
  }
}

/** The elements of a query's `result`, read as each type it may be. */
class ResultReadings {
  readonly vector: SeriesReading;
  readonly matrix: SeriesReading;
  readonly pair: PairReading;

  constructor(path: string, options: PrometheusQueryOptions) {
    // Only a matrix has a grid to fill, and only its histogram points come in numbers.
    this.vector = new SeriesReading("vector", (element) => vectorSeries(path, element), {
      seriesLimit: options.seriesLimit,
    });
    this.matrix = new SeriesReading("matrix", (element) => matrixSeries(path, element), options);
    this.pair = new PairReading(path);
  }

  add(elements: readonly unknown[]): void {
    for (const element of elements) {
      this.vector.add(element);
      this.matrix.add(element);
      this.pair.add(element);
    }
  }
}

/** What stands in the list whose elements the reader took, and how the reader ends the text up to that list. */
const TAKEN = "read as it came";
const LIST_ENDS = "]}}";

/**
 * The answer of one query, read as its parts come: the series one by one, and the envelope around them once it ended.
 *
 * The type of the result is not known before that, since a server may write it behind the series, so the elements are
 * read as every type until then: a reading they do not fit ends at the first of them, and its failure is told only
 * where the answer turns out to be of its type. What is wrong with an answer is told in the order a body read whole
 * would be: that it is not the envelope, the error it reports, its notices, and only then its data.
 */
class QueryReading {
  private readonly lists: ItemsTakers;
  private readonly reader = jsonListReader([ENVELOPE.DATA, RESULT.RESULT], (text) => readObjects(text, this.lists));
  private readonly readings: ResultReadings;
  private isJson = true;
  /** The body's text up to where it is longer than the longest text it is compared with, which is `unsupported`. */
  private opening = "";
  private readonly unsupported: string;

  constructor(
    private readonly path: string,
    private readonly requestedPath: string,
    private readonly options: PrometheusQueryOptions,
  ) {
    this.lists = matrixLists(path, options);
    this.readings = new ResultReadings(path, options);
    this.unsupported = unsupportedPathText(requestedPath);
  }

  /** Takes the body's next bytes. A body that turns out to be no JSON is still taken to its end, for its size. */
  take(part: Buffer): void {
    if (this.opening.length <= this.unsupported.length) this.opening += part.toString("latin1");
    if (!this.isJson) return;
    try {
      this.readings.add(this.reader.take(part));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      this.isJson = false;
    }
  }

  /** The answer, once the body ended. */
  answer(status: number): PrometheusAnswer<PrometheusQueryData> {
    const envelope = this.isJson ? parseEnvelope(this.markedText()) : null;
    const { data, notices } = readEnvelope(this.path, this.requestedPath, envelope, { status, body: this.opening });
    return { value: this.data(data), notices, truncatedByServer: truncatedBy(notices) };
  }

  /** The body without the elements the reader took, and `TAKEN` where they stood, or null where the body is no object. */
  private markedText(): string | null {
    const [head, text] = [this.reader.head(), this.reader.end()];
    if (head === null || text === null) return text;
    const opened = head.length - LIST_ENDS.length;
    return `${text.slice(0, opened)}${JSON.stringify(TAKEN)}${text.slice(opened)}`;
  }

  private data(value: unknown): PrometheusQueryData {
    const data = membersOf(this.path, value, "the query result");
    const result = data.source[RESULT.RESULT];
    switch (data.source[RESULT.TYPE]) {
      case RESULT_TYPES.VECTOR:
        return this.readingsOf(result, "a vector").vector.data();
      case RESULT_TYPES.MATRIX:
        return this.readingsOf(result, "a matrix").matrix.data();
      case RESULT_TYPES.SCALAR:
        return this.readingsOf(result, "a scalar").pair.data("scalar");
      case RESULT_TYPES.STRING:
        return this.readingsOf(result, "a string").pair.data("string");
      default:
        throw unreadable(this.path, "expected a vector, matrix, scalar or string result");
    }
  }

  /**
   * The readings of `result`. One without the mark is another list than the reader saw, under a name written with
   * escapes or for the second time: the parser reads such a name too, and of two with one name the last.
   */
  private readingsOf(result: unknown, what: string): ResultReadings {
    const elements = list(this.path, result, what);
    if (elements.length === 1 && elements[0] === TAKEN) return this.readings;
    const readings = new ResultReadings(this.path, this.options);
    readings.add(giveItems([...elements], this.lists));
    return readings;
  }
}

/**
 * One metadata entry. `type` classifies the family and is required. `unit` only describes it, and
 * VictoriaMetrics v1.152.0 sends `type` and `help` alone, so an entry without it has no unit rather than
 * an empty one this client made up, and its type and help are still read.
 */
function metadataEntry(value: unknown): PrometheusMetadataEntry {
  const entry = membersOf(PATHS.METADATA, value, "a metadata entry");
  const unit = entry.descriptiveText(METADATA_FIELDS.UNIT);
  return {
    type: entry.text(METADATA_FIELDS.TYPE),
    help: entry.text(METADATA_FIELDS.HELP),
    ...(unit === undefined ? {} : { unit }),
  };
}

/** One rule group. Its `limit` only describes it, and Mimir v3.2.8 leaves it out. */
function ruleGroup(value: unknown): PrometheusRuleGroup {
  const group = membersOf(PATHS.RULES, value, "a rule group");
  const rules = list(PATHS.RULES, group.source[RULE_GROUP_FIELDS.RULES], "a rule group's rules");
  const hasLimit = group.source[RULE_GROUP_FIELDS.LIMIT] !== undefined;
  return {
    name: group.text(RULE_GROUP_FIELDS.NAME),
    file: group.text(RULE_GROUP_FIELDS.FILE),
    interval: group.number(RULE_GROUP_FIELDS.INTERVAL),
    ...(hasLimit ? { limit: group.number(RULE_GROUP_FIELDS.LIMIT) } : {}),
    evaluationTime: group.number(RULE_GROUP_FIELDS.EVALUATION_TIME),
    lastEvaluation: group.text(RULE_GROUP_FIELDS.LAST_EVALUATION),
    rules: rules.map((entry) => rule(entry)),
  };
}

function rule(value: unknown): PrometheusRule {
  const entry = membersOf(PATHS.RULES, value, "a rule");
  const common = {
    name: entry.text(RULE_FIELDS.NAME),
    query: entry.text(RULE_FIELDS.QUERY),
    labels: entry.labels(RULE_FIELDS.LABELS),
    health: entry.text(RULE_FIELDS.HEALTH),
    lastError: entry.optionalText(RULE_FIELDS.LAST_ERROR),
    evaluationTime: entry.number(RULE_FIELDS.EVALUATION_TIME),
    lastEvaluation: entry.text(RULE_FIELDS.LAST_EVALUATION),
  };
  switch (entry.source[RULE_FIELDS.TYPE]) {
    case RULE_TYPES.RECORDING:
      return { kind: "recording", ...common };
    case RULE_TYPES.ALERTING: {
      const alerts = entry.source[RULE_FIELDS.ALERTS];
      return {
        kind: "alerting",
        ...common,
        duration: entry.number(RULE_FIELDS.DURATION),
        keepFiringFor: entry.number(RULE_FIELDS.KEEP_FIRING_FOR),
        annotations: entry.labels(RULE_FIELDS.ANNOTATIONS),
        state: entry.text(RULE_FIELDS.STATE),
        // Null on every call that excluded them, the Go nil slice, which is an empty list (4.3). The member
        // itself is always written, so a rule without it is a document this client cannot read.
        alerts:
          alerts === null ? [] : list(PATHS.RULES, alerts, "an alerting rule's alerts").map((item) => alert(item)),
      };
    }
    default:
      throw unreadable(PATHS.RULES, "expected a recording or an alerting rule");
  }
}

function alert(value: unknown): PrometheusAlert {
  const entry = membersOf(PATHS.RULES, value, "an alert");
  return {
    labels: entry.labels(ALERT_FIELDS.LABELS),
    annotations: entry.labels(ALERT_FIELDS.ANNOTATIONS),
    state: entry.text(ALERT_FIELDS.STATE),
    activeAt: entry.optionalText(ALERT_FIELDS.ACTIVE_AT),
    value: entry.text(ALERT_FIELDS.VALUE),
  };
}

/**
 * One active target. Its pool, URL, health and labels identify and classify it and are required. The
 * scrape interval and timeout only describe it, and VictoriaMetrics v1.152.0 leaves both out, keeping
 * them among the discovered labels instead, so a target without them has neither rather than a value
 * this client derived, and the target is still listed.
 */
function target(value: unknown): PrometheusTarget {
  const entry = membersOf(PATHS.TARGETS, value, "a target");
  const scrapeInterval = entry.descriptiveText(TARGET_FIELDS.SCRAPE_INTERVAL);
  const scrapeTimeout = entry.descriptiveText(TARGET_FIELDS.SCRAPE_TIMEOUT);
  return {
    scrapePool: entry.text(TARGET_FIELDS.SCRAPE_POOL),
    scrapeUrl: entry.text(TARGET_FIELDS.SCRAPE_URL),
    health: entry.text(TARGET_FIELDS.HEALTH),
    lastError: entry.text(TARGET_FIELDS.LAST_ERROR),
    lastScrape: entry.text(TARGET_FIELDS.LAST_SCRAPE),
    lastScrapeDuration: entry.number(TARGET_FIELDS.LAST_SCRAPE_DURATION),
    ...(scrapeInterval === undefined ? {} : { scrapeInterval }),
    ...(scrapeTimeout === undefined ? {} : { scrapeTimeout }),
    labels: entry.labels(TARGET_FIELDS.LABELS),
    discoveredLabels: entry.labels(TARGET_FIELDS.DISCOVERED_LABELS),
  };
}

function namedCounts(value: unknown, what: string): NamedCount[] {
  return list(PATHS.TSDB, value, what).map((item) => {
    const counted = membersOf(PATHS.TSDB, item, `an entry of ${what}`);
    return { name: counted.text(TSDB_FIELDS.NAME), value: counted.number(TSDB_FIELDS.VALUE) };
  });
}

/**
 * The TSDB status. Its two ranked lists are required, and so is every member of head statistics that
 * were sent. The head statistics themselves only describe the head block, and VictoriaMetrics v1.152.0
 * leaves them out whole, answering statistics of its own beside the two lists, so such a status has no
 * head and its lists are still read.
 */
function tsdbStatus(value: unknown): PrometheusTsdbStatus {
  const status = membersOf(PATHS.TSDB, value, "the TSDB status");
  const lists = {
    seriesByMetric: namedCounts(status.source[TSDB_FIELDS.SERIES_BY_METRIC], "the series counts by metric"),
    valuesByLabel: namedCounts(status.source[TSDB_FIELDS.VALUES_BY_LABEL], "the value counts by label"),
  };
  const sent = status.source[TSDB_FIELDS.HEAD];
  if (sent === undefined) return lists;
  const head = membersOf(PATHS.TSDB, sent, "the head block statistics");
  return {
    head: {
      series: head.number(TSDB_FIELDS.NUM_SERIES),
      chunks: head.number(TSDB_FIELDS.CHUNK_COUNT),
      minTimeMs: head.number(TSDB_FIELDS.MIN_TIME),
      maxTimeMs: head.number(TSDB_FIELDS.MAX_TIME),
    },
    ...lists,
  };
}

// ============================================================================
// Parameters
// ============================================================================

type QueryParams = [string, string][];

/** Float seconds, the form the handlers' `parseTime` reads first. */
function windowParams(window: TimeWindow): QueryParams {
  return [
    [PARAMS.START, String(window.startSeconds)],
    [PARAMS.END, String(window.endSeconds)],
  ];
}

/**
 * The two rules calls of 4.4 and 4.6, as {@link RuleFilter} names them: the listing, which leaves out every
 * live alert, and the rules of one name in one group, which carry theirs. A group's own facts come from its
 * listing entry, which holds every member a read of that group alone would, so that read is never sent.
 */
function ruleParams(filter: RuleFilter | undefined): QueryParams {
  if (filter === undefined) return [[PARAMS.EXCLUDE_ALERTS, EXCLUDE_ALERTS]];
  return [
    [PARAMS.RULE_GROUP, filter.group],
    [PARAMS.FILE, filter.file],
    [PARAMS.RULE_NAME, filter.ruleName],
  ];
}

// ============================================================================
// Transport
// ============================================================================

const PARTIAL_TSDB_STATUS =
  "The server warned that its TSDB status is partial: it could not read every store behind it, so no figure is shown. " +
  "Try again when every store answers.";

class PrometheusHttpTransport implements PrometheusTransport {
  constructor(private readonly deps: HttpTransportDeps) {}

  /**
   * One instant query (5.1). The expression is sent exactly as written, `#` comments and all. `timeout` is
   * the deadline in seconds, the form the handler's `parseDuration` reads first. `limit` caps the series on
   * the server where that is supported, and it asks for one series more than the shaper shows (5.4): the
   * engine keeps at most ten warnings and can drop its own truncation notice among them, so the extra
   * series is how a server-side cut is still seen, the way the capped lists ask for their cap plus one
   * (4.3). No `time` parameter, so the server evaluates at its own now. The request aborts on the caller's
   * signal or at the deadline, whichever comes first (5.2).
   *
   * The answer is read as it comes, and of its series only what `options` says a result shows is kept (`QueryReading`):
   * under the byte cap it may still hold a million and a half samples.
   */
  async query(expression: string, options: PrometheusQueryOptions): Promise<PrometheusAnswer<PrometheusQueryData>> {
    // Sent in this order as an application/x-www-form-urlencoded body, the one type Go's `ParseForm` reads a POST
    // body under: without it the server would see no `query`.
    const form = {
      [PARAMS.QUERY]: expression,
      [PARAMS.TIMEOUT]: String(options.timeoutMs / MS_PER_SECOND),
      [PARAMS.LIMIT]: String(options.seriesLimit + 1),
    };
    const deadline = AbortSignal.timeout(options.timeoutMs);
    const url = this.deps.endpoint.url(PATHS.QUERY);
    const reading = new QueryReading(PATHS.QUERY, url.pathname, options);
    const status = await this.exchangeInParts(
      {
        method: "POST",
        url,
        form,
        signal: AbortSignal.any(options.signal === undefined ? [deadline] : [options.signal, deadline]),
        maxBytes: this.deps.maxResponseBytes,
      },
      (part) => reading.take(part),
    );
    return reading.answer(status);
  }

  async metricNames(window: TimeWindow, limit: number): Promise<CappedList<string> & PartialList<string>> {
    const { data, notices } = await this.call(PATHS.METRIC_NAMES, [
      ...windowParams(window),
      [PARAMS.LIMIT, String(limit)],
    ]);
    return {
      items: texts(PATHS.METRIC_NAMES, data, "the metric names"),
      truncatedByServer: truncatedBy(notices),
      ...partialBy(notices),
    };
  }

  async labelNames(selector: string, window: TimeWindow): Promise<readonly string[]> {
    const { data } = await this.call(PATHS.LABELS, [[PARAMS.MATCH, selector], ...windowParams(window)]);
    return texts(PATHS.LABELS, data, "the label names");
  }

  async seriesLabels(
    selector: string,
    window: TimeWindow,
    limit: number,
  ): Promise<CappedList<Readonly<Record<string, string>>>> {
    const { data, notices } = await this.call(PATHS.SERIES, [
      [PARAMS.MATCH, selector],
      ...windowParams(window),
      [PARAMS.LIMIT, String(limit)],
    ]);
    return {
      items: list(PATHS.SERIES, data, "the series").map((entry) => textRecord(PATHS.SERIES, entry, "a series")),
      truncatedByServer: truncatedBy(notices),
    };
  }

  /**
   * The metadata of one metric. The answer is keyed by the family the server resolved the name to, and
   * only that key is read, as an own property: a name such as `constructor` must never reach
   * `Object.prototype`, and an empty answer is the engine saying it holds none (4.4).
   */
  async metadata(metric: string): Promise<readonly PrometheusMetadataEntry[]> {
    const { data } = await this.call(PATHS.METADATA, [
      [PARAMS.METRIC, metric],
      [PARAMS.LIMIT, ONE_FAMILY],
    ]);
    const families = asObject(PATHS.METADATA, data, "the metadata");
    if (!Object.hasOwn(families, metric)) return [];
    return list(PATHS.METADATA, families[metric], "a family's metadata").map((entry) => metadataEntry(entry));
  }

  async rules(filter?: RuleFilter): Promise<PartialList<PrometheusRuleGroup>> {
    const { data, notices } = await this.call(PATHS.RULES, ruleParams(filter));
    const discovery = asObject(PATHS.RULES, data, "the rules");
    const groups = list(PATHS.RULES, discovery[RULE_GROUP_FIELDS.GROUPS], "the rule groups");
    return { items: groups.map((entry) => ruleGroup(entry)), ...partialBy(notices) };
  }

  async scrapePools(): Promise<readonly string[]> {
    const { data } = await this.call(PATHS.SCRAPE_POOLS);
    const discovery = asObject(PATHS.SCRAPE_POOLS, data, "the scrape pools");
    return texts(PATHS.SCRAPE_POOLS, discovery[SCRAPE_POOLS_FIELD], "the scrape pool names");
  }

  async targets(pool?: string): Promise<PartialList<PrometheusTarget>> {
    const params: QueryParams =
      pool === undefined
        ? [[PARAMS.STATE, ACTIVE_TARGETS]]
        : [
            [PARAMS.STATE, ACTIVE_TARGETS],
            [PARAMS.SCRAPE_POOL, pool],
          ];
    const { data, notices } = await this.call(PATHS.TARGETS, params);
    const discovery = asObject(PATHS.TARGETS, data, "the targets");
    const active = list(PATHS.TARGETS, discovery[TARGETS_FIELDS.ACTIVE], "the active targets");
    return { items: active.map((entry) => target(entry)), ...partialBy(notices) };
  }

  /**
   * Liveness, then readiness, each answer recorded in the order it was asked (6.2). Driven by the answers
   * and never by naming a product: only a 404 from /-/healthy, the answer that says the path does not
   * exist, sends the probe to /health, and that 404 stays in the record so a reader sees which path spoke.
   */
  async health(): Promise<PrometheusHealth> {
    const liveness = await this.probe(PATHS.HEALTHY);
    const fallback = liveness.status === NOT_FOUND_STATUS ? [await this.probe(PATHS.HEALTH_FALLBACK)] : [];
    const readiness = await this.probe(PATHS.READY);
    return { probes: [liveness, ...fallback, readiness] };
  }

  async buildInfo(): Promise<PrometheusBuildInfo> {
    const { data } = await this.call(PATHS.BUILD_INFO);
    return { version: membersOf(PATHS.BUILD_INFO, data, "the build information").text(BUILD_FIELDS.VERSION) };
  }

  /** Only the start time is required: Thanos v0.42.5 sends neither of the other two. */
  async runtimeInfo(): Promise<PrometheusRuntimeInfo> {
    const { data } = await this.call(PATHS.RUNTIME_INFO);
    const info = membersOf(PATHS.RUNTIME_INFO, data, "the runtime information");
    const serverTime = info.descriptiveText(RUNTIME_FIELDS.SERVER_TIME);
    const storageRetention = info.descriptiveText(RUNTIME_FIELDS.STORAGE_RETENTION);
    return {
      startTime: info.text(RUNTIME_FIELDS.START_TIME),
      ...(serverTime === undefined ? {} : { serverTime }),
      ...(storageRetention === undefined ? {} : { storageRetention }),
    };
  }

  async flags(): Promise<Readonly<Record<string, string>>> {
    const { data } = await this.call(PATHS.FLAGS);
    return textRecord(PATHS.FLAGS, data, "the flags");
  }

  /**
   * The cut is sent under both names: Prometheus reads `limit` and ignores `topN`, and VictoriaMetrics
   * reads `topN` and ignores `limit`, answering its default ten without it (measured on v3.13.3 and
   * v1.152.0, `tsdb-status-50-topn` in the fixtures). An answer that came with a warning is refused: its
   * counts are sums over the stores that answered, which no panel could tell from the whole.
   */
  async tsdbStatus(limit: number): Promise<PrometheusTsdbStatus> {
    const cut = String(limit);
    const { data, notices } = await this.call(PATHS.TSDB, [
      [PARAMS.LIMIT, cut],
      [PARAMS.TOP_N, cut],
    ]);
    if (partialBy(notices).partial) throw new PrometheusTransportError("unmeasurable", PARTIAL_TSDB_STATUS);
    return tsdbStatus(data);
  }

  /**
   * One health answer's status. The body is never read: at best it is a sentence of text, and only the
   * status is a fact. A 401 or 403 is not a health fact but a refused credential (5.5), so it is raised as
   * one rather than recorded as a server that is down.
   */
  private async probe(path: string): Promise<HealthProbe> {
    const response = await this.exchange(this.getRequest(path));
    if (response.status === UNAUTHORIZED_STATUS || response.status === FORBIDDEN_STATUS) {
      throw refusedCredentials(path, response.status);
    }
    return { path, status: response.status };
  }

  private call(path: string, params?: QueryParams): Promise<EnvelopeContent> {
    return this.read(path, this.getRequest(path, params));
  }

  /** Every call that is not a query: a GET with its parameters in the URL, under the request deadline. */
  private getRequest(path: string, params?: QueryParams): OutboundRequest {
    return {
      method: "GET",
      url: this.deps.endpoint.url(path, params === undefined ? undefined : new URLSearchParams(params)),
      signal: AbortSignal.timeout(this.deps.requestTimeoutMs),
      maxBytes: this.deps.maxResponseBytes,
    };
  }

  private async read(path: string, request: OutboundRequest): Promise<EnvelopeContent> {
    const response = await this.exchange(request);
    return readEnvelope(path, request.url.pathname, parseEnvelope(response.body), response);
  }

  /**
   * The sender's failures in this seam's vocabulary. A `RequestFailure` keeps its reason as the category,
   * and its message and detail as they are: the sender never puts a header value or a body in either.
   * Anything else is rethrown unchanged rather than dressed up as a category it may not be: above all the
   * `ConnectionError` the sender refuses a 3xx with, which already names only the status and the target's
   * origin (#1085 S2), a refusal of the call's egress service, which is Studio's own answer, and a defect the
   * sender did not classify.
   */
  private async exchange(request: OutboundRequest): Promise<InboundResponse> {
    try {
      return await this.deps.send(request);
    } catch (error) {
      throw ofTheSeam(error);
    }
  }

  /**
   * `exchange` for an answer that is read as it comes: hands `take` the body's bytes and answers the status once they
   * ended. An answer that is not read to its end, whatever ended the reading, gives its connection back closed.
   */
  private async exchangeInParts(request: OutboundRequest, take: (part: Buffer) => void): Promise<number> {
    let answer: InboundParts | undefined;
    try {
      answer = await this.deps.sendInParts(request);
      // oxlint-disable-next-line no-await-in-loop -- one part after the other, as they come.
      for (let part = await answer.read(); part !== null; part = await answer.read()) take(part);
      return answer.status;
    } catch (error) {
      throw ofTheSeam(error);
    } finally {
      answer?.close();
    }
  }
}

/** A failure of the sender in the seam's vocabulary, and any other as it is (`exchange`). */
function ofTheSeam(error: unknown): unknown {
  return error instanceof RequestFailure
    ? new PrometheusTransportError(error.reason, error.message, error.detail)
    : error;
}

/** The transport for one connection, over the session's sender. */
export function createHttpTransport(deps: HttpTransportDeps): PrometheusTransport {
  return new PrometheusHttpTransport(deps);
}

/**
 * The headers every request of the connection carries, which the session's sender is built with: the JSON accept,
 * the `Authorization` header these credentials make, when they make one, and the connection's tenant, when it names
 * one, whose form `connection-options.ts` checked. The credentials are checked here, once, before any sender exists
 * (#1085 S3): a refused credential throws from this call, and nothing is ever sent.
 */
export function connectionHeaders(
  credentials: PrometheusCredentials,
  tenant?: string,
): Readonly<Record<string, string>> {
  const authorization = authorizationFor(credentials);
  return Object.freeze({
    [ACCEPT_HEADER]: JSON_MEDIA_TYPE,
    ...(authorization === undefined ? {} : { [AUTHORIZATION_HEADER]: authorization }),
    ...(tenant === undefined ? {} : { [TENANT_HEADER]: tenant }),
  });
}
