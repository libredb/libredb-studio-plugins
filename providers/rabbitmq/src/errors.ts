/**
 * Every error, warning and caution sentence of the RabbitMQ provider, with its class, and the one boundary every call
 * of the record and every path of a read ends in.
 *
 * No broker text is ever quoted: a reply text or an HTTP body is only matched against a fixed pattern that picks a
 * sentence, and the code alone picks one when nothing matches. Names are free text that anyone with configure
 * permission writes, so a name in a sentence is a JSON string literal with every control and bidi character escaped,
 * and cut after 64 characters in prose. A name inside a request a sentence quotes is never cut, because a cut name
 * addresses another stream.
 *
 * An error built here is registered as the provider's own, and `rabbitmqBoundary` passes through only those and the
 * refusals of the call's egress service (`egress.ts` records each one it saw); anything else becomes a fixed sentence
 * and its original value is dropped, because Studio sends an error's message to the client and history keeps it.
 *
 * THE CLASSES ARE THE PACKAGE'S OWN, named as the Studio classes the legacy provider raised, so every module and test
 * reads as the legacy one did: each carries the contract kind Studio answers it as, and the record turns an own error
 * into the SDK's `providerError` of that kind at the contract's edge (`toThrown`). A `RangeError` or `TypeError` from
 * the codec, a defect of ours, rises as itself, and so does a refusal of the egress service, which is Studio's own
 * answer and never the broker's.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";
import { isTlsFailureCode, type TransportFailureKind } from "@libredb/provider-sdk/net";
import {
  RABBITMQ_BODY_CEILING_BYTES,
  RABBITMQ_BODY_PREFIX_BYTES,
  RABBITMQ_CELL_CHARS,
  RABBITMQ_FRAME_MIN_BYTES,
  RABBITMQ_IDLE_MS,
  RABBITMQ_LAST_HINT_BACKSTEP,
  RABBITMQ_LISTING_PAGE_SIZE,
  RABBITMQ_MGMT_DEPTH,
  RABBITMQ_MIN_VERSION,
  RABBITMQ_NAME_MAX_BYTES,
  RABBITMQ_NAME_PROSE_CHARS,
  RABBITMQ_PAYLOAD_JSON_DEPTH,
  RABBITMQ_PEEK_ANSWER_MS,
  RABBITMQ_PEEK_MAX_ROWS,
  RABBITMQ_READ_MAX_ROWS,
  RABBITMQ_READ_WIRE_BYTES,
  RABBITMQ_RESULT_BUDGET_BYTES,
} from "./limits";

// =====================================================================================================================
// Classes
// =====================================================================================================================

/** The contract kinds the package raises. */
export type RabbitMQErrorKind = Extract<
  ProviderErrorKind,
  | "config"
  | "connection"
  | "authentication"
  | "query"
  | "timeout"
  | "cancelled"
  | "refused-before-send"
  | "byte-budget-refusal"
  | "time-budget-refusal"
>;

/** A failure of this package, carrying the contract kind Studio answers it as. */
export class RabbitMQError extends Error {
  constructor(
    message: string,
    readonly kind: RabbitMQErrorKind,
  ) {
    super(message);
    this.name = "RabbitMQError";
  }
}

/** A configuration refused before anything is sent, or a broker the package does not read: `config`. */
export class DatabaseConfigError extends RabbitMQError {
  constructor(message: string) {
    super(message, "config");
    this.name = "DatabaseConfigError";
  }
}

/** A connection that could not be made or has ended: `connection`. */
export class ConnectionError extends RabbitMQError {
  constructor(message: string) {
    super(message, "connection");
    this.name = "ConnectionError";
  }
}

/** The broker refused the credential: `authentication`. */
export class AuthenticationError extends RabbitMQError {
  constructor(message: string) {
    super(message, "authentication");
    this.name = "AuthenticationError";
  }
}

/** A refusal of one request, or of the broker's answer to it: `query`. */
export class QueryError extends RabbitMQError {
  constructor(message: string) {
    super(message, "query");
    this.name = "QueryError";
  }
}

/**
 * A refusal made before the request itself is sent, after the checks of the queue it names at most:
 * `refused-before-send`, thrown with outcome not-sent.
 */
export class RefusedBeforeSendError extends RabbitMQError {
  constructor(message: string) {
    super(message, "refused-before-send");
    this.name = "RefusedBeforeSendError";
  }
}

/**
 * The rule of the read request a parser refusal names (`request.ts`): the request is no JSON object, writes a key twice
 * or a key it does not read, names no readable virtual host or stream, writes a start of none of its forms, an offset
 * that is no whole number or past the signed 64-bit range, a timestamp of no ISO-8601 form, a day its month does not
 * have or an instant before 1970, or a limit outside its range.
 */
export type ReadRequestRule =
  | "not-an-object"
  | "repeated-key"
  | "unknown-key"
  | "names"
  | "from"
  | "offset-not-whole"
  | "offset-too-large"
  | "timestamp-form"
  | "timestamp-day"
  | "timestamp-before-epoch"
  | "limit";

/**
 * A read request the parser refuses, before any request or socket: a refusal before send like any other, carrying
 * the rule it broke, which the agent's reader answers as its refusal code.
 */
export class ReadRequestRefusal extends RefusedBeforeSendError {
  constructor(
    message: string,
    readonly rule: ReadRequestRule,
  ) {
    super(message);
    this.name = "ReadRequestRefusal";
  }
}

/** A step that ran out of time: `timeout`, with the bound it ran out of where one is named. */
export class TimeoutError extends RabbitMQError {
  constructor(
    message: string,
    readonly timeoutMs?: number,
  ) {
    super(message, "timeout");
    this.name = "TimeoutError";
  }
}

/** A run stopped by its cancel or by the session's close: `cancelled`. */
export class QueryCancelledError extends RabbitMQError {
  constructor(message: string) {
    super(message, "cancelled");
    this.name = "QueryCancelledError";
  }
}

/** An agent read whose answer is past its byte budget, refused rather than cut: `byte-budget-refusal`. */
export class ByteBudgetRefusal extends RabbitMQError {
  constructor(message: string) {
    super(message, "byte-budget-refusal");
    this.name = "ByteBudgetRefusal";
  }
}

/** An agent read that ran out of its time budget, refused rather than answered in part: `time-budget-refusal`. */
export class TimeBudgetRefusal extends RabbitMQError {
  constructor(message: string) {
    super(message, "time-budget-refusal");
    this.name = "TimeBudgetRefusal";
  }
}

/**
 * A request of the SDK's text transport that did not complete, built by the package's `TransportFailures`
 * (`management/client.ts`): the SDK's kind, whether the answer had begun, and the SDK's own sentence unchanged, whose
 * bracketed tail is the runtime's code (`transportCode`). Never raised past the record: the management client maps
 * every one to a sentence of this module.
 */
export class RabbitMQTransportFailure extends Error {
  readonly truncated: boolean;

  constructor(
    readonly kind: TransportFailureKind,
    message: string,
    truncated = false,
  ) {
    super(message);
    this.name = "RabbitMQTransportFailure";
    this.truncated = truncated;
  }
}

/**
 * A failure as the record throws it: an own error as `providerError`'s value of its kind and words, outcome not-sent
 * for a refusal before send, carrying the own error as its `cause` (installed as the `Error`
 * constructor's `cause` option installs it: writable, configurable and not enumerable, since `providerError`'s details
 * hold no cause), and anything else, the egress service's refusal and a defect of ours, as itself.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof RabbitMQError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}

// =====================================================================================================================
// Own errors
// =====================================================================================================================

/** Every error this module built, so the boundary can tell an own error from a value that only has the same class. */
const OWN = new WeakSet<Error>();

function own<E extends Error>(error: E): E {
  OWN.add(error);
  return error;
}

export function configError(sentence: string): DatabaseConfigError {
  return own(new DatabaseConfigError(sentence));
}

export function connectionError(sentence: string): ConnectionError {
  return own(new ConnectionError(sentence));
}

export function authenticationError(sentence: string): AuthenticationError {
  return own(new AuthenticationError(sentence));
}

export function queryError(sentence: string): QueryError {
  return own(new QueryError(sentence));
}

/** A refusal before send from inside a read, whose boundary passes only own errors. */
export function refusedBeforeSend(sentence: string): RefusedBeforeSendError {
  return own(new RefusedBeforeSendError(sentence));
}

export function readRequestRefusal(sentence: string, rule: ReadRequestRule): ReadRequestRefusal {
  return own(new ReadRequestRefusal(sentence, rule));
}

export function timeoutError(sentence: string, timeoutMs?: number): TimeoutError {
  return own(new TimeoutError(sentence, timeoutMs));
}

export function cancelledError(sentence: string): QueryCancelledError {
  return own(new QueryCancelledError(sentence));
}

/** Whether `error` was built by this module. */
export function isOwnError(error: unknown): boolean {
  return error instanceof Error && OWN.has(error);
}

/** Every refusal the call's egress service raised or handed a socket, as `egress.ts` saw it. */
const EGRESS_REFUSALS = new WeakSet<Error>();

/** Records `error` as the egress service's refusal, which the boundary passes on as the very object. */
export function recordEgressRefusal(error: Error): Error {
  EGRESS_REFUSALS.add(error);
  return error;
}

/** Whether `error` is a refusal of the egress service. */
export function isEgressRefusal(error: unknown): error is Error {
  return error instanceof Error && EGRESS_REFUSALS.has(error);
}

// =====================================================================================================================
// Names and endpoints in sentences
// =====================================================================================================================

/**
 * Characters a JSON string literal leaves raw but a sentence must not, those Studio refuses in a confirmation reader's
 * sentence: DEL, the C1 controls, the line and paragraph separators and every format character, the bidi controls among
 * them. JSON.stringify already escapes the C0 controls.
 */
const UNSAFE_IN_PROSE = /[\u007F-\u009F\u2028\u2029\p{Cf}]/gu;

function escapedLiteral(text: string): string {
  // A character past the first plane is escaped as its two code units, the one form JSON has for it.
  return JSON.stringify(text).replace(UNSAFE_IN_PROSE, (character) =>
    character
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}

/** A name in prose: the escaped JSON string literal of its first 64 code points, and "..." after it when cut. */
export function quoteName(name: string): string {
  const codePoints = [...name];
  if (codePoints.length <= RABBITMQ_NAME_PROSE_CHARS) return escapedLiteral(name);
  return `${escapedLiteral(codePoints.slice(0, RABBITMQ_NAME_PROSE_CHARS).join(""))}...`;
}

/** A name inside a quoted request: the same escaping, never cut, so JSON.parse gives the name back. */
export function quoteNameInRequest(name: string): string {
  return escapedLiteral(name);
}

/** "{host}:{port}", an IPv6 literal in brackets. */
export function endpointText(host: string, port: number): string {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

// =====================================================================================================================
// Connection: fields, TLS and what is refused before any socket
// =====================================================================================================================

export const PATH_PREFIX_NO_SLASH = "Path prefix starts with /, for example /rabbitmq.";
export const PATH_PREFIX_DOT_SEGMENT = "Path prefix may not contain an empty, . or .. segment.";
export const PATH_PREFIX_NOT_PLAIN = "Path prefix takes a plain path: no %, ? or #.";
export const PATH_PREFIX_API_SEGMENT =
  "Path prefix may not contain a segment named api, which Studio reserves for the management API's own paths.";

export const PLAINTEXT_REFUSAL =
  'This connection would send its password without TLS to a host that is not this machine, where anyone on the path can read it. Choose an SSL mode under SSL / TLS and use the TLS ports (15671 for management, 5671 for AMQP). Or tick "Send the password without TLS", which this connection then does on every management request and read.';

export const USER_REQUIRED =
  "Username is required: RabbitMQ checks a user on the management API and on AMQP, such as studio-reader. Nothing was sent.";
export const PASSWORD_REQUIRED =
  "Password is required: RabbitMQ checks one on the management API and on AMQP. Nothing was sent.";
export const USER_COLON =
  "Username holds a colon, which Basic authentication cannot carry; check the user name. Nothing was sent.";

/** A credential holding a C0 control or DEL, naming the field and never the value. */
export function credentialControl(field: "Username" | "Password"): string {
  return `${field} holds a control character, which the management API and AMQP cannot carry; re-enter it. Nothing was sent.`;
}

export const AMQP_PORT_SHAPE = "AMQP port must be a whole number from 1 to 65535, such as 5672. Nothing was sent.";

/** A connection field of the wrong JSON type, from a seed or the API. */
export function fieldWrongType(field: string, expected: string): string {
  return `The connection's ${field} must be ${expected}; nothing was sent.`;
}

export const BROKER_OPERATIONS_WORDS = "Broker operations must be off or peek. Nothing was sent.";

export const AMQP_PORT_REQUIRED =
  "Reading a stream needs AMQP port: set it on the connection (5672, or 5671 with TLS).";
export const AMQP_PORT_EMPTY_CAUTION =
  "AMQP port is empty, so this connection browses streams but cannot read their messages; set AMQP port to read them.";
/** A call handed no egress service: nothing is dialled, neither the management API nor AMQP. */
export const RABBITMQ_NO_EGRESS_SERVICE =
  "This connection was handed no egress service, so the broker is not dialled: Studio's host hands one on every call.";
export const PROVIDER_CLOSED = "This connection was closed while Studio was using it, so nothing more was read.";

/** The floor as a person reads it: "4.2.0" is "4.2", while a floor with a patch of its own keeps it. */
function floorText(floor: string): string {
  return floor.endsWith(".0") ? floor.slice(0, -2) : floor;
}

/** A broker below the supported floor. `version` has passed the shape check of the open. */
export function versionTooOld(version: string, floor = RABBITMQ_MIN_VERSION): DatabaseConfigError {
  return configError(`This broker runs RabbitMQ ${version}; Studio supports ${floorText(floor)} and later.`);
}

/** A `rabbitmq_version` that fails the shape check, never shown. */
export function versionUnreadable(floor = RABBITMQ_MIN_VERSION): DatabaseConfigError {
  return configError(
    `This server's management API reports a version Studio cannot read; Studio supports RabbitMQ ${floorText(floor)} and later.`,
  );
}

// =====================================================================================================================
// Management API failures
// =====================================================================================================================

/** "1 message" or "3 messages". */
function counted(count: number | bigint, singular: string, plural: string): string {
  return `${count} ${count === 1 || count === BigInt(1) ? singular : plural}`;
}

/** A byte cap as the sentences name it: whole MiB or KiB, else bytes. */
function capText(bytes: number): string {
  if (bytes % 1_048_576 === 0) return `${bytes / 1_048_576} MiB`;
  if (bytes % 1_024 === 0) return `${bytes / 1_024} KiB`;
  return `${bytes} bytes`;
}

export type ErrorSite = "connect" | "browse" | "test-connection" | "read";

export interface ManagementFailureContext {
  /** endpointText of the management endpoint. */
  readonly endpoint: string;
  /** The route's fixed label, such as "the queue listing"; never a URL or a name. */
  readonly route: string;
  /** whoami: `/api/whoami`; server: overview, alarms, extensions, vhosts, nodes, a listing of every virtual host; vhost: listings and policies; object: details, bindings, type check, tracking; peek: the one POST. */
  readonly scope: "whoami" | "server" | "vhost" | "object" | "peek";
  readonly site: ErrorSite;
  readonly vhost?: string;
  readonly name?: string;
}

/** A listed vhost the account may not read: the folder's unavailable count. */
export function vhostUnavailableSentence(vhost: string): string {
  return `This user has no permissions on virtual host ${quoteName(vhost)}: grant them to show its queues and exchanges.`;
}

/**
 * A 404 or a 401 on a vhost-scoped route, or a 401 on an object's; objects.ts turns it into the folder's unavailable
 * count. Built by `vhostAccess`, and by `typedVhostRefused` for a vhost the user typed, and registered as own like
 * every builder's error.
 */
export class VhostAccessError extends QueryError {
  constructor(
    message: string,
    readonly vhost: string,
  ) {
    super(message);
    this.name = "VhostAccessError";
    OWN.add(this);
  }
}

/** The vhost-access refusal of a vhost-scoped route. */
function vhostAccess(vhost: string): VhostAccessError {
  return new VhostAccessError(vhostUnavailableSentence(vhost), vhost);
}

/**
 * The same refusal of a vhost the user typed. The tree asks for one the broker has just listed, while a typed one can
 * be missing: 4.4 answers the two alike (measured on 4.4.1), so the sentence names both.
 */
export function typedVhostRefused(vhost: string): VhostAccessError {
  return new VhostAccessError(
    `Virtual host ${quoteName(vhost)} does not exist, or this user has no permissions on it: check the name, or grant this user permissions on the virtual host.`,
    vhost,
  );
}

/**
 * A missing vhost or object, over HTTP or AMQP. Its own class, so the agent read can give it the words of a vhost the
 * user may not use: 4.2 and 4.3 answer the two differently, which would tell a vhost the user cannot list apart from
 * one that does not exist.
 */
export class ObjectNotFoundError extends QueryError {
  constructor(
    message: string,
    readonly vhost: string,
    readonly object: string,
  ) {
    super(message);
    this.name = "ObjectNotFoundError";
    OWN.add(this);
  }
}

/** A missing vhost or object, over HTTP or AMQP. */
function missingObject(vhost: string, name: string): ObjectNotFoundError {
  return new ObjectNotFoundError(
    `Virtual host ${quoteName(vhost)} has no queue, stream or exchange ${quoteName(name)}, or the virtual host does not exist: refresh the tree.`,
    vhost,
    name,
  );
}

/**
 * An object route's 404 not_found. On 4.2 and 4.3 it means the user may not use the vhost; 4.4 answers it for a missing
 * object and a missing vhost too (measured on 4.4.1), so the sentence names the three with what helps in each.
 */
function missingOrHidden(vhost: string, name: string): ObjectNotFoundError {
  return new ObjectNotFoundError(
    `Virtual host ${quoteName(vhost)} does not exist, this user has no permissions on it, or it has no queue, stream or exchange ${quoteName(name)}: refresh the tree, or grant this user permissions on the virtual host.`,
    vhost,
    name,
  );
}

/** RabbitMQ's own 404 body for a vhost this user may not see, and on 4.4 for anything it does not have. */
const RABBITMQ_NOT_FOUND = /"error"\s*:\s*"not_found"/;

/**
 * A 404 on a vhost or object route whose body is not RabbitMQ's (no not_found, no Object Not Found): the vhost was
 * deleted, or a proxy in front of the management API answered for it, such as one that decodes %2F.
 */
export function vhostOrProxyNotFound(vhost: string): QueryError {
  return queryError(
    `Virtual host ${quoteName(vhost)} does not exist, or a proxy in front of the management API answered for it: refresh the tree.`,
  );
}

/** Any value the boundary does not recognise. */
function unexpected(route: string): QueryError {
  return queryError(`Studio could not read the broker's answer for ${route}.`);
}

/** A 401 by its answer's fixed patterns: localhost-only, no management tag, else the credential sentence. */
function whoamiRefusal(bodyText: string): AuthenticationError {
  if (/User can only log in via localhost/.test(bodyText))
    return authenticationError(
      "This broker accepts this user only from its own host: create a dedicated user for Studio.",
    );
  if (/Not management user/.test(bodyText))
    return authenticationError("This user may not use the management API: give it the management tag.");
  return authenticationError("The broker refused this username and password on the management API.");
}

/** An HTTP status other than 2xx; `bodyText` is matched only against fixed patterns, never quoted. */
export function managementStatusError(status: number, bodyText: string, context: ManagementFailureContext): Error {
  if (context.scope === "peek") return peekStatusError(status, bodyText, context);
  if (status >= 500) return serverError(context, status);
  if (context.scope === "whoami") {
    if (status === 401) return whoamiRefusal(bodyText);
    if (status === 404)
      return connectionError(
        `${context.endpoint} has no RabbitMQ management API at /api/whoami: check Management port (15672, or 15671 with TLS) and Path prefix.`,
      );
  }
  if (status === 401 && /Not monitor user/.test(bodyText))
    return queryError(
      `The broker shows ${context.route} only to a user with the monitoring or administrator tag, and this user has neither.`,
    );
  if (status === 400 && /Stats in management UI are disabled/.test(bodyText))
    return queryError(`${STATISTICS_OFF}, and without them it does not answer ${context.route}.`);
  if (context.scope === "server" && status === 401) return whoamiRefusal(bodyText);
  if (context.scope !== "vhost" && context.scope !== "object") return unexpected(context.route);
  if (status === 401) return vhostAccess(context.vhost ?? "");
  if (status === 404) {
    const objectNotFound = /Object Not Found/.test(bodyText);
    // A 404 RabbitMQ did not write, such as a proxy's HTML page for a decoded %2F.
    if (!objectNotFound && !RABBITMQ_NOT_FOUND.test(bodyText)) return vhostOrProxyNotFound(context.vhost ?? "");
    if (context.scope === "object")
      return (objectNotFound ? missingObject : missingOrHidden)(context.vhost ?? "", context.name ?? "");
    return vhostAccess(context.vhost ?? "");
  }
  return unexpected(context.route);
}

/** A 5xx answer. */
function serverError(context: ManagementFailureContext, status: number): ConnectionError {
  return connectionError(`The management API at ${context.endpoint} answered with a server error (${status}).`);
}

/** The code the SDK's text transport puts in brackets at the end of its own sentence; the management client reads it too. */
export function transportCode(error: RabbitMQTransportFailure): string | undefined {
  return /\(([A-Z][A-Z0-9_]*)\)$/.exec(error.message)?.[1];
}

/** A connection that failed before the answer was complete. */
function connectionFailed(endpoint: string): ConnectionError {
  return connectionError(`The connection to ${endpoint} failed before the management API answered completely.`);
}

/** At connect, a refused, reset or non-HTTP answer by the transport's code; the generic failure otherwise. */
function networkFailure(error: RabbitMQTransportFailure, context: ManagementFailureContext): ConnectionError {
  if (context.site === "connect" && !error.truncated) {
    const code = transportCode(error);
    if (code === "ECONNREFUSED")
      return connectionError(
        `Nothing listens on ${context.endpoint}: check Management port and that the rabbitmq_management plugin is enabled.`,
      );
    if (code === "ECONNRESET")
      return connectionError(
        `${context.endpoint} closed the connection without an HTTP answer: check that Management port is the management API (15672, or 15671 with TLS).`,
      );
    if (code === "HPE_INVALID_CONSTANT")
      return connectionError(
        `${context.endpoint} answered with something that is not HTTP: this looks like an AMQP port, or this port needs TLS; Management port is usually 15672 (15671 with TLS).`,
      );
  }
  return connectionFailed(context.endpoint);
}

/** TLS to a plain listener, for both endpoints, and only for that. */
function notTls(endpoint: string): ConnectionError {
  return connectionError(
    `${endpoint} does not speak TLS: choose SSL mode disable under SSL / TLS, or use the TLS port (15671 for management, 5671 for AMQP).`,
  );
}

/** Both endpoints: the certificate failed verification for this host (unknown CA, self-signed, name). */
export function tlsCertificateUntrusted(endpoint: string): ConnectionError {
  return connectionError(
    `${endpoint} presented a certificate Studio does not trust for this host: check the CA certificate under SSL / TLS, and that the certificate names the host set in Host.`,
  );
}

/** Both endpoints: the broker refused the TLS connection, in practice Studio's client certificate. */
export function tlsClientCertificateRefused(endpoint: string): ConnectionError {
  return connectionError(
    `${endpoint} refused the TLS connection: check the client certificate and key under SSL / TLS (shown in verify-ca and verify-full).`,
  );
}

export type TlsFailureKind = "not-tls" | "certificate" | "client-certificate";

/**
 * What a plain listener answers a TLS hello with, measured on Node 24.14.0, Bun 1.4.2 and Node 26.10.0: an HTTP
 * listener gives EPROTO on Node and ERR_SSL_WRONG_VERSION_NUMBER on Bun, an AMQP listener's protocol header
 * ERR_SSL_PACKET_LENGTH_TOO_LONG on Node 24.
 */
const PLAIN_LISTENER_CODES: ReadonlySet<string> = new Set([
  "EPROTO",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_SSL_PACKET_LENGTH_TOO_LONG",
]);

/**
 * A TLS failure by the runtime's code, for both endpoints. A certificate verification result is one of the SDK's
 * TLS failure codes without an ERR_ prefix (OpenSSL's X509_V_ERR_* names), and ERR_TLS_CERT_ALTNAME_INVALID is the
 * host name check. Anything else that ends a TLS connection is the broker refusing it: an alert such as
 * ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED, or a reset or close with no code, which is how Bun, and Node for a
 * certificate from another CA, report a TLS 1.3 client-certificate refusal (measured).
 */
export function tlsFailureKind(code: string | undefined): TlsFailureKind {
  if (code === undefined) return "client-certificate";
  if (PLAIN_LISTENER_CODES.has(code)) return "not-tls";
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID" || (isTlsFailureCode(code) && !code.startsWith("ERR_"))) {
    return "certificate";
  }
  return "client-certificate";
}

/** The sentence of a TLS failure by its code. */
function tlsFailure(endpoint: string, code: string | undefined): ConnectionError {
  const kind = tlsFailureKind(code);
  if (kind === "not-tls") return notTls(endpoint);
  return kind === "certificate" ? tlsCertificateUntrusted(endpoint) : tlsClientCertificateRefused(endpoint);
}

/** A redirect: the Location, its origin included, is never shown. */
function redirected(endpoint: string): ConnectionError {
  return connectionError(
    `${endpoint} answered with a redirect, which Studio does not follow: set Host, Management port and Path prefix to the management API itself.`,
  );
}

/** An encoded body: the transport's own sentence names the server's token, so it is never passed on. */
function encoded(endpoint: string): ConnectionError {
  return connectionError(
    `${endpoint} answered with a compressed or encoded body, which Studio does not read: check Path prefix and any proxy in front of the management API.`,
  );
}

/** A read cancelled before consume-ok: nothing was read. */
export const READ_CANCELLED_BEFORE_START = "The read was stopped before it started; nothing was read.";

/** The cancel of a GET: a read's before it started, anything else's because the connection closed. */
function cancelledAt(site: ErrorSite): QueryCancelledError {
  return cancelledError(site === "read" ? READ_CANCELLED_BEFORE_START : PROVIDER_CLOSED);
}

/**
 * A failure of the SDK's text transport on a management GET, by kind; its message is never passed on. A deadline
 * and a byte cap carry numbers only the client knows, so the client maps them with `managementTimeout` and
 * `managementTooLarge` first, and either reaching this is the unexpected-answer sentence.
 */
export function managementTransportError(error: RabbitMQTransportFailure, context: ManagementFailureContext): Error {
  switch (error.kind) {
    case "timeout":
    case "too-large":
      return unexpected(context.route);
    case "aborted":
      return cancelledAt(context.site);
    case "tls":
      return tlsFailure(context.endpoint, transportCode(error));
    case "redirect":
      return redirected(context.endpoint);
    case "encoding":
      return encoded(context.endpoint);
    case "unreachable":
      return connectionFailed(context.endpoint);
    case "network":
      return networkFailure(error, context);
  }
}

/** An answer larger than the route's cap. */
export function managementTooLarge(context: ManagementFailureContext, capBytes: number): QueryError {
  return queryError(`The broker's answer for ${context.route} is larger than the ${capText(capBytes)} Studio accepts.`);
}

/** An answer nested deeper than the management depth limit. */
export function managementTooDeep(context: ManagementFailureContext): QueryError {
  return queryError(
    `The broker's answer for ${context.route} nests deeper than ${RABBITMQ_MGMT_DEPTH} levels, which Studio does not accept.`,
  );
}

/** A 200 whose body does not parse as JSON. */
export function managementNotJson(context: ManagementFailureContext): ConnectionError {
  return connectionError(
    `${context.endpoint} answered with something that is not the management API's JSON: check Management port and Path prefix.`,
  );
}

/** An answer the route's typed decoder refuses. */
export function managementWrongShape(context: ManagementFailureContext): QueryError {
  return queryError(`The broker's answer for ${context.route} is not in the shape Studio reads.`);
}

/** A GET that ran past its deadline. */
export function managementTimeout(context: ManagementFailureContext, seconds: number): TimeoutError {
  return timeoutError(
    `The management API at ${context.endpoint} did not answer ${context.route} within ${seconds} s.`,
    seconds * 1_000,
  );
}

/** The refusal of a path segment `.` or `..` built from a name, which RFC 3986 dot-segment removal would drop. */
export function dotSegmentRefusal(): QueryError {
  return queryError(
    "Studio cannot address a virtual host, queue, stream or exchange named . or .. over the management API.",
  );
}

/** The refusal of an empty name in a path segment that cannot address the default exchange. */
export function emptyNameRefusal(): QueryError {
  return queryError(
    "Studio cannot address a virtual host, queue, stream or exchange with an empty name over the management API.",
  );
}

/** A kind this provider does not declare, named escaped. */
export function unknownKind(kind: string): QueryError {
  return queryError(`RabbitMQ declares no object kind ${quoteName(kind)}.`);
}

/** A full management or bindings limiter queue. */
export const MANAGEMENT_SLOTS_FULL =
  "Too many management requests are waiting on this Studio server; try again when one ends.";
/** The overview's alarm status when the broker reports none. */
export const NO_ALARM_STATUS = "No resource alarm";
/** The overview's `tableCountSampledFrom` where the broker's totals hold no queues. */
export const OVERVIEW_COUNT_NOT_SENT = "no count, because the broker sent none";
/** Beside a total the broker counts for this user alone. */
export const OVERVIEW_OF_THE_USER = "Of the virtual hosts this user has permissions on.";
/** Beside the count of running nodes where some are not: as many names as fit in one name's bound, and the rest counted. */
export function nodesDown(names: readonly string[]): string {
  let named = names[0] ?? "";
  let count = 1;
  for (const name of names.slice(1)) {
    if (named.length + name.length + 2 > RABBITMQ_NAME_MAX_BYTES) break;
    named += `, ${name}`;
    count += 1;
  }
  const rest = names.length - count;
  return `Not running: ${named}${rest > 0 ? ` and ${rest} more` : ""}. The totals may leave out what a stopped node holds.`;
}

/** The sessions panel of a user to whom the broker lists that user's own connections alone. */
export const SESSIONS_NEED_A_TAG =
  "The broker lists every client's connection only to a user with the monitoring or the administrator tag, which this user does not have.";

// =====================================================================================================================
// The boundary
// =====================================================================================================================

export interface BoundaryContext {
  readonly site: ErrorSite;
  /** endpointText of the endpoint the failing step addressed. */
  readonly endpoint: string;
  /** A route's fixed label, or "the stream read" on a read. */
  readonly route: string;
}

/**
 * The one boundary every call of the record and every path of a read ends in. An own error, the refusal of a call
 * without an egress service among them, and a refusal of the egress service, at the open or at a dial, pass through
 * unchanged; a RabbitMQTransportFailure the client did not map becomes its row by kind; anything else,
 * a SyntaxError, a TypeError or a DOMException included, becomes the unexpected-answer sentence. The original value is never the message,
 * the detail or the cause.
 */
export function rabbitmqBoundary(error: unknown, context: BoundaryContext): Error {
  if (isOwnError(error)) return error as Error;
  if (isEgressRefusal(error)) return error;
  if (error instanceof RabbitMQTransportFailure) {
    switch (error.kind) {
      case "aborted":
        return cancelledAt(context.site);
      case "tls":
        return tlsFailure(context.endpoint, transportCode(error));
      case "redirect":
        return redirected(context.endpoint);
      case "encoding":
        return encoded(context.endpoint);
      case "unreachable":
      case "network":
        return connectionFailed(context.endpoint);
      // A deadline and a byte cap carry numbers only the management client knows, so it maps them itself.
      case "timeout":
      case "too-large":
        return unexpected(context.route);
    }
  }
  return unexpected(context.route);
}

// =====================================================================================================================
// Test Connection cautions
// =====================================================================================================================

export const ALARM_CAUTION =
  "The broker reports an active resource alarm, so publishers are blocked; reads still work.";
export const NO_VHOSTS_CAUTION =
  "This user has no permissions on any virtual host, so there is nothing to show: grant it permissions on each virtual host it should browse.";

/**
 * The one readable-queue caution of Test Connection, for every virtual host together: how many queues, in how many
 * virtual hosts. `complete` is false when a bound, the deadline or an unclassified answer left a queue unchecked, and
 * the count is then a floor. It names no queue: `readableQueueStatement` does, in that queue's own detail.
 */
export function readableQueuesCaution(queues: number, vhosts: number, complete: boolean): string {
  const found = `${complete ? "" : "at least "}${counted(queues, "classic or quorum queue", "classic or quorum queues")}`;
  return `This account can read ${found} in ${counted(vhosts, "virtual host", "virtual hosts")}, so a client using it could take ${queues === 1 ? "its" : "their"} messages. Studio consumes none, and peeks at them only where Broker operations allows it.${complete ? "" : " Not every virtual host or queue was checked."}`;
}

/** What a readable classic or quorum queue's Access part says. */
export function readableQueueStatement(vhost: string, queue: string): string {
  return `This account can read classic or quorum queue ${quoteName(queue)} in virtual host ${quoteName(vhost)}: a client using it could take its messages. Studio consumes none, and peeks at them only where Broker operations allows it; narrow the read permission to stream names to refuse both.`;
}

// =====================================================================================================================
// Tree and details
// =====================================================================================================================

export const STREAMS_HIDDEN_SENTENCE =
  "Other queue types fill this virtual host's listing page, so Studio cannot list its streams; a stream is still readable by a typed read.";

const grouped = (count: number): string => count.toLocaleString("en-US");

/**
 * The `sampledFrom` of a full Streams folder; `held` is the number of streams the page held, below 500 when other
 * queue types sort into the same page.
 */
export function streamsSampledFrom(filteredCount: number, held: number): string {
  const streams = held === 1 ? "the 1 stream that sorts" : `the ${grouped(held)} streams that sort`;
  return `one page of ${grouped(filteredCount)} queues and streams sorted by type, which holds ${streams} last by name`;
}

/** The `sampledFrom` of a Queues folder above 500; the count of classic or quorum queues is approximate when known. */
export function queuesSampledFrom(filteredCount: number, approximateQueues: number | null): string {
  const about =
    approximateQueues === null ? "" : `, about ${grouped(approximateQueues)} of them classic or quorum queues`;
  return `one ${RABBITMQ_LISTING_PAGE_SIZE}-name page of ${grouped(filteredCount)} queues and streams, by name${about}`;
}

/** The `sampledFrom` of an Exchanges folder above 500. */
export function exchangesSampledFrom(filteredCount: number): string {
  return `one ${RABBITMQ_LISTING_PAGE_SIZE}-name page of ${grouped(filteredCount)} exchanges, by name`;
}

/** What a queue's Messages part says: how to look at its messages, and what that does to them. */
export function queueMessagesStatement(vhost: string, queue: string): string {
  return `Studio reads a queue's messages only when asked: where Broker operations on this connection allows it, run ${peekRequestText(vhost, queue)}. ${PEEK_EFFECT}`;
}
export const QUEUE_SUMMARY_NOTE = "The broker samples these figures; they can lag by up to about 10 seconds.";
export const STREAM_SUMMARY_NOTE =
  "A stream's message count is sampled every 5 seconds and can include compressed batches that no AMQP reader receives.";

/** A queue or a stream whose answer holds no consumer list, as with the broker's statistics off. */
export const CONSUMERS_NOT_PUBLISHED =
  "The broker published no consumer list for this queue, so Studio cannot say whether it has consumers.";

/** The title of a detail's summary part. */
export function summaryLabel(sampledAt: string): string {
  return `Summary (sampled at ${sampledAt})`;
}

// =====================================================================================================================
// The read request
// =====================================================================================================================

/** A key outside the four, named escaped and cut like any user text. */
export function repeatedRequestKey(key: string): string {
  return `The read request names ${quoteName(key)} more than once; write each key once.`;
}

export function unknownRequestKey(key: string): string {
  return `Unknown key ${quoteName(key)} in the read request; the keys are vhost, stream, from and limit.`;
}

export const FROM_FORMS =
  '"from" is "first", "last", "next", {"offset": n}, {"timestamp": "<ISO-8601 with a zone>"} or {"age": "<n><unit>"}, with unit Y, M (months), D, h, m (minutes) or s.';
export const LIMIT_RANGE = `"limit" must be a whole number from 1 to ${RABBITMQ_READ_MAX_ROWS}.`;
export const NAMES_REQUIRED = `"vhost" and "stream" are required strings of 1 to ${RABBITMQ_NAME_MAX_BYTES} bytes, without NUL, and not . or ..`;
export const OFFSET_NOT_WHOLE =
  "The offset must be a non-negative whole number; above 9007199254740991 write it as a digit string.";
export const OFFSET_TOO_LARGE = "The offset must be at most 9223372036854775807.";
export const TIMESTAMP_BEFORE_EPOCH = "The timestamp must be at or after 1970-01-01T00:00:00Z.";
export const TIMESTAMP_FORM =
  'The timestamp must be ISO-8601 with a zone, as YYYY-MM-DDThh:mm with optional seconds of at most three decimals, then Z, +hh:mm or -hh:mm, such as "2026-09-23T00:00:00Z" or "2026-09-23T03:00:00+03:00", because RabbitMQ would otherwise read it in the Studio server\'s time zone.';
export const TIMESTAMP_DAY = "The timestamp names a day of a month that does not have it.";
export const BROKER_READ_VALUES =
  '"read" is "queues", "exchanges", "bindings", "policies", "consumers", "connections", "channels" or "nodes"; to read a stream\'s messages leave "read" out and name "vhost" and "stream".';
export function unknownBrokerReadKey(key: string, read: string, keys: readonly string[]): string {
  const known =
    keys.length === 1 ? `only key is ${keys[0]}` : `keys are ${keys.slice(0, -1).join(", ")} and ${keys.at(-1)}`;
  return `Unknown key ${quoteName(key)} in a read of ${read}; the ${known}.`;
}
export const BROKER_READ_VHOST = `"vhost" is one virtual host's name, 1 to ${RABBITMQ_NAME_MAX_BYTES} bytes, without NUL, and not . or ..; leave it out to read every virtual host this account can list.`;
export const BROKER_READ_NAME = `"name" is a part of a name, 1 to ${RABBITMQ_NAME_MAX_BYTES} bytes, without NUL, matched as written, with the letters A to Z in either case; leave it out to read every name.`;
export const QUEUE_SORT_WORDS =
  '"sort" is "name", "messages", "messages_ready" or "messages_unacknowledged"; the last three put the largest first.';
export const REQUEST_NOT_OBJECT =
  'A RabbitMQ read request is one JSON object, such as {"vhost": "/", "stream": "orders", "from": "last", "limit": 50}.';
export const REQUEST_EMPTY = 'The editor is empty: write a read request such as {"vhost": "/", "stream": "orders"}.';
export const REQUEST_PARAMS = "Bound params are not supported: a RabbitMQ read request has no placeholders.";

// =====================================================================================================================
// A peek at a queue's messages
// =====================================================================================================================

/** The request of a peek, its names whole. */
function peekRequestText(vhost: string, queue: string): string {
  return `{"vhost": ${quoteNameInRequest(vhost)}, "queue": ${quoteNameInRequest(queue)}, "peek": true}`;
}

/** What a peek does to the messages it shows, said wherever a person decides on one. */
const PEEK_EFFECT =
  "The broker hands the messages out, marks them redelivered and puts them back; a consumer working meanwhile can get later ones first.";

export const PEEK_FORM = `A queue's messages are read with "peek": true, such as ${peekRequestText("/", "orders.dlq")}. ${PEEK_EFFECT}`;
export function unknownPeekKey(key: string): string {
  return `Unknown key ${quoteName(key)} in a peek at a queue; the keys are vhost, queue, peek and limit.`;
}
export const PEEK_NAMES = '"vhost" and "queue" are required strings, not empty, without NUL, and not . or ..';
export const PEEK_LIMIT_RANGE = `"limit" of a peek must be a whole number from 1 to ${RABBITMQ_PEEK_MAX_ROWS}.`;

export const PEEK_OFF = `This connection does not look at a queue's messages: set Broker operations to "Peek at queue messages" in its settings to allow it. ${PEEK_EFFECT} Nothing was sent.`;
export const PEEK_READ_ONLY = `This connection is read-only, and a peek changes a queue. ${PEEK_EFFECT} Nothing was sent.`;

/** A refusal of a queue after its check: no message of it was asked for. */
const refusedQueue = (sentence: string): string => `${sentence} No message was asked for.`;
export function peekOfStream(vhost: string, name: string): string {
  return refusedQueue(
    `${quoteName(name)} is a stream, which is read without any effect on its messages: run {"vhost": ${quoteNameInRequest(vhost)}, "stream": ${quoteNameInRequest(name)}}.`,
  );
}
/** The refusal of a name that no queue has and an exchange does. */
export function peekOfExchange(vhost: string, name: string): string {
  return refusedQueue(
    `${quoteName(name)} is an exchange of virtual host ${quoteName(vhost)}, not a queue; Studio peeks at classic and quorum queues only.`,
  );
}
export function peekOfOtherType(name: string): string {
  return refusedQueue(`${quoteName(name)} is neither a classic nor a quorum queue, the two types Studio peeks at.`);
}
export function peekOfExclusive(name: string): string {
  return refusedQueue(
    `${quoteName(name)} is an exclusive queue, which the broker opens only to the connection that declared it.`,
  );
}
export function peekOfSingleActiveConsumer(name: string): string {
  return refusedQueue(
    `${quoteName(name)} has a single active consumer, which is there to get the messages in order, and a peek would break that order.`,
  );
}
/** A quorum queue without a majority of its members, or without a leader: the broker never answers its peek. */
export function peekOfUnavailable(name: string): string {
  return refusedQueue(
    `${quoteName(name)} is a quorum queue that cannot answer now: too few of its members are online, or none leads it.`,
  );
}
export function peekOfDelayedRetry(name: string): string {
  return refusedQueue(
    `${quoteName(name)} is a quorum queue that delays every message put back (delayed-retry-type), so a peek would keep its messages from their consumers.`,
  );
}
export function peekOfZeroDeliveryLimit(name: string): string {
  return refusedQueue(
    `${quoteName(name)} is a quorum queue with a delivery limit of 0, so a peek the broker cannot finish would drop its messages.`,
  );
}
/**
 * A quorum queue counts a peek the broker could not finish as a failed delivery, and drops a message past its delivery
 * limit. Before 4.4 one message with an AMQP 1.0 application property of type uuid is enough for that, measured on
 * 4.2.9 and 4.3.6.
 */
export function peekOfQuorum(name: string): string {
  return refusedQueue(
    `${quoteName(name)} is a quorum queue, and before RabbitMQ 4.4 repeated peeks can make one drop messages. Studio peeks at it once every node runs 4.4 or later and the feature flag rabbitmq_4.4.0 is enabled, which this broker does not report.`,
  );
}

export function peekAccessRefused(vhost: string, name: string): string {
  return `This user has no read permission on queue ${quoteName(name)} in virtual host ${quoteName(vhost)}, and a peek needs it.`;
}
/** A 500 of the peek, whose body is empty: one of the messages asked for cannot be written as JSON or as AMQP 0-9-1. */
export const PEEK_UNREADABLE =
  'The broker answered the peek with a server error (500) and no message, as it does when it cannot write one of them, such as one with a property that is not UTF-8. A smaller "limit" shows the messages before that one. Do not repeat the same peek of a quorum queue: the broker can count it as a failed delivery, and past the queue\'s delivery limit it drops or dead-letters a message.';

/** A status of the peek other than 200; what is no refusal of its own reads as the queue's detail would. */
function peekStatusError(status: number, bodyText: string, context: ManagementFailureContext): Error {
  const [vhost, name] = [context.vhost ?? "", context.name ?? ""];
  if (status === 500) return queryError(PEEK_UNREADABLE);
  if (status === 401 && /read access to queue/.test(bodyText)) return queryError(peekAccessRefused(vhost, name));
  if (status === 400 && /RESOURCE_LOCKED/.test(bodyText)) return queryError(peekOfExclusive(name));
  return managementStatusError(status, bodyText, { ...context, scope: "object" });
}

export function peekTooLarge(capBytes: number): string {
  return `The messages asked for are larger than the ${capText(capBytes)} Studio accepts for one peek: ask for fewer with a smaller "limit".`;
}

export const PEEK_CANCELLED_BEFORE_SENT = "The peek was stopped before it asked for a message.";
/** What becomes of a peek nobody waits for any more. */
export const PEEK_LEFT_TO_FINISH = `Studio gives the broker up to ${RABBITMQ_PEEK_ANSWER_MS / 1_000} s to finish the peek, so that its messages go back to the queue, marked redelivered.`;
export const PEEK_CANCELLED = `The peek was stopped before the broker answered. ${PEEK_LEFT_TO_FINISH}`;

/** The read's deadline during the peek, before its POST was sent or after. */
export function peekTimeout(endpoint: string, seconds: number, sent: boolean): TimeoutError {
  return timeoutError(
    sent
      ? `The management API at ${endpoint} did not answer the peek within ${seconds} s. ${PEEK_LEFT_TO_FINISH}`
      : `The peek waited ${seconds} s for an earlier request to finish and asked for no message.`,
    seconds * 1_000,
  );
}

export const PEEK_EMPTY = "The queue has no message ready. A message a consumer holds unacknowledged is not shown.";
/**
 * The messages still ready behind the last one shown; a larger `limit` is advised only where it shows more, since the
 * broker stops short of the limit at 64 MiB of bodies.
 */
export function peekBehind(behind: number, shown: number, limit: number): string {
  const more = `${grouped(behind)} more ${behind === 1 ? "message is" : "messages are"} ready behind ${shown === 1 ? "this one" : `these ${shown}`}`;
  if (shown < limit) return `${more}; the broker answered fewer than the ${limit} asked for.`;
  return limit < RABBITMQ_PEEK_MAX_ROWS
    ? `${more}: raise "limit", at most ${RABBITMQ_PEEK_MAX_ROWS}, to see more.`
    : `${more}, the most a peek shows.`;
}

// =====================================================================================================================
// A read of the broker
// =====================================================================================================================

/** More of `what` matched than the read answered; `limit` is advised only where raising it shows more. */
export function rowsNotShown(what: string, shown: number, matched: number, limit: number): string {
  const raise = shown === limit && limit < RABBITMQ_READ_MAX_ROWS;
  return `${grouped(matched)} ${what} match and the first ${grouped(shown)} are shown: name a longer part in "name"${raise ? `, or raise "limit", at most ${RABBITMQ_READ_MAX_ROWS}` : ""}.`;
}

/** The broker lists `what` whole only to a user with one of two tags, and says nothing where it lists less. */
export function ownRowsOnly(what: string): string {
  return `This user has neither the monitoring nor the administrator tag, so the broker lists only its own ${what}: others may be open.`;
}

const STATISTICS_OFF =
  "The broker's statistics are off (management_agent.disable_metrics_collector or management.disable_stats)";

/** The overview's word for a broker with its statistics off. */
export const OVERVIEW_WITHOUT_STATISTICS = `${STATISTICS_OFF}, so it counts no messages and no rates.`;
/** The tables panel of a broker that sent no figure of any queue. */
export const QUEUES_WITHOUT_STATISTICS = `${STATISTICS_OFF}, so it sent no figures of its queues.`;

/** An empty listing of `what` from a broker with its statistics off, which can be empty whatever is open. */
export function emptyWithoutStatistics(what: string): string {
  return `${STATISTICS_OFF}, so this empty answer does not say that there are no ${what}.`;
}

/** Rows of `what` with no figure in any of them, from a broker with its statistics off. */
export function figuresWithoutStatistics(what: string): string {
  return `${STATISTICS_OFF}, so it sent no figures of these ${what}: the empty cells are not 0, and the order says nothing of them.`;
}

/** The columns with a cell the broker sent no figure for, and when it sends none. */
export function brokerFiguresNotPublished(read: "queues" | "nodes", columns: readonly string[]): string {
  const when =
    read === "queues"
      ? "It counts rates on AMQP 0-9-1 channels alone, once a queue has had such an operation, and it has no figure of a queue just declared or on a node that is down, nor any while its statistics are off."
      : "It sends none for a node that is down, or while its statistics are off.";
  return `The broker published no figure for some cells of ${columns.join(", ")}: they are empty, not 0. ${when}`;
}

/** Rows sorted by a count that some of them have none of. */
export function sortedAsZero(sort: string): string {
  return `A queue with no ${sort} is ordered as if it held 0, so this order says nothing of it.`;
}

/** A Stop of a read of the broker, whose one GET was sent and not yet answered. */
export const BROKER_READ_CANCELLED = "The read was stopped before the broker answered; nothing was read.";

// =====================================================================================================================
// The type check
// =====================================================================================================================

/** The editor's refusal of a queue named as a stream: a classic or quorum one is pointed to the peek. */
export function queueNotStream(vhost: string, name: string, type: string): string {
  if (type !== "classic" && type !== "quorum") return notAStream(name, type);
  return `${quoteName(name)} is a ${type} queue, not a stream. To look at its messages, where Broker operations on this connection allows it, run ${peekRequestText(vhost, name)}. ${PEEK_EFFECT}`;
}

/** The editor's refusal of a name that no queue has and an exchange does. */
export function exchangeNotStream(vhost: string, name: string): string {
  return `${quoteName(name)} is an exchange of virtual host ${quoteName(vhost)}, not a stream; Studio reads streams only.`;
}

/** The type check's refusal: the type is named only when it is classic or quorum, never another broker value. */
export function notAStream(name: string, type: string): string {
  if (type === "classic" || type === "quorum")
    return `${quoteName(name)} is a ${type} queue; Studio reads streams only, because reading a queue removes messages.`;
  return `${quoteName(name)} is not a stream; Studio reads streams only.`;
}

// =====================================================================================================================
// Read failures before consume-ok
// =====================================================================================================================

export type ProtocolFact =
  | "frame-too-large"
  | "frame-end"
  | "unknown-field"
  | "body-ceiling"
  | "header-too-large"
  | "unexpected-frame"
  | "unknown-frame-type"
  | "missing-offset"
  | "malformed-frame";

const PROTOCOL_FACTS: Readonly<Record<ProtocolFact, string>> = Object.freeze({
  "frame-too-large": "a frame larger than the negotiated size",
  "frame-end": "a frame without its end marker",
  "unknown-field": "an unknown field type",
  "body-ceiling": `a message body above ${capText(RABBITMQ_BODY_CEILING_BYTES)}`,
  "header-too-large": "a content header above its limit",
  "unexpected-frame": "a frame out of sequence",
  "unknown-frame-type": "a frame of an unknown type",
  "missing-offset": "a message without its stream offset",
  "malformed-frame": "a frame whose fields do not fit its size",
});

/** A protocol violation: a fixed phrase per case, never the peer's bytes. */
export function amqpProtocolError(endpoint: string, fact: ProtocolFact): ConnectionError {
  return connectionError(
    `The server at ${endpoint} broke the AMQP 0-9-1 protocol (${PROTOCOL_FACTS[fact]}); the read was stopped.`,
  );
}

export interface AmqpCloseInfo {
  readonly replyCode: number;
  /** Matched only against fixed patterns; never quoted. */
  readonly replyText: string;
  readonly classId: number;
  readonly methodId: number;
  readonly scope: "connection" | "channel";
}

export interface ReadFailureContext {
  readonly endpoint: string;
  readonly vhost: string;
  readonly stream: string;
  /** The type check's `online` and `members`, for the no-replica sentences. */
  readonly online: readonly string[];
  readonly members: readonly string[];
}

const NO_LOCAL_REPLICA = /does not have a running replica on the local node/;

/** Which no-replica sentence the type check's node lists select. */
function noReplica(context: ReadFailureContext): QueryError {
  const name = quoteName(context.stream);
  if (context.online.length === 0) return queryError(`No replica of stream ${name} is reported online.`);
  const online = new Set(context.online);
  if (context.members.length > 0 && context.members.every((member) => online.has(member)))
    return queryError(
      `The node behind AMQP port may still be starting its replica of stream ${name}: read again in a few seconds.`,
    );
  return queryError(
    `The node behind AMQP port holds no running replica of stream ${name}; replicas are reported online on other nodes: point AMQP port at one of them.`,
  );
}

/** A connection.close or channel.close before consume-ok, by reply code and the fixed patterns; the text is never quoted. */
export function amqpCloseError(close: AmqpCloseInfo, context: ReadFailureContext): Error {
  const vhost = quoteName(context.vhost);
  switch (close.replyCode) {
    case 403:
      return close.scope === "connection"
        ? authenticationError("The broker refused this username and password on the AMQP port.")
        : queryError(
            `This user may not read stream ${quoteName(context.stream)}: its read permission pattern on ${vhost} does not match the name.`,
          );
    case 530:
      if (/^NOT_ALLOWED - vhost .* not found$/.test(close.replyText))
        return queryError(`The broker has no virtual host ${vhost}.`);
      if (/^NOT_ALLOWED - access to vhost /.test(close.replyText))
        return authenticationError(
          `This user may not open virtual host ${vhost} over AMQP: grant it permissions there.`,
        );
      return authenticationError(
        `Virtual host ${vhost} does not exist, or this user may not open it over AMQP: check both in the management UI.`,
      );
    case 404:
      return missingObject(context.vhost, context.stream);
    case 406:
      if (NO_LOCAL_REPLICA.test(close.replyText)) return noReplica(context);
      // The broker refuses x-stream-offset on anything but a stream: the type changed after the type check.
      return queryError(notAStream(context.stream, ""));
    case 541:
      return conversionAtConsume(context.stream);
    default:
      return unexpected("the stream read");
  }
}

/** Nothing listens on the AMQP port. */
export function amqpUnreachable(endpoint: string): ConnectionError {
  return connectionError(`Nothing listens on ${endpoint}: check the address and AMQP port.`);
}

/** TLS to a plain AMQP listener, and only that: the AMQP mapping picks it with `tlsFailureKind`, as the management side does. */
export function amqpNotTls(endpoint: string): ConnectionError {
  return notTls(endpoint);
}

/** Plain AMQP to a TLS port. */
export function amqpExpectsTls(endpoint: string): ConnectionError {
  return connectionError(`${endpoint} expects TLS: choose an SSL mode under SSL / TLS, or use 5672.`);
}

/** No AMQP session started: another service on the port, or silence. */
export function amqpNoSession(endpoint: string): ConnectionError {
  return connectionError(`${endpoint} did not start an AMQP session: check that AMQP port is 5672 (5671 with TLS).`);
}

/** A protocol header other than 0-9-1 in answer to Studio's. */
export function amqpOtherProtocol(endpoint: string): ConnectionError {
  return connectionError(
    `${endpoint} speaks another protocol version than AMQP 0-9-1: check that AMQP port is 5672 or 5671, not 5552 or 15672.`,
  );
}

/** A server that offers no PLAIN mechanism. */
export function amqpNoPlain(endpoint: string): ConnectionError {
  return connectionError(`The server at ${endpoint} offers no PLAIN login, the only one Studio uses.`);
}

/** A frame size below RabbitMQ's own floor, not the protocol's. */
export function frameMaxTooSmall(bytes: number): ConnectionError {
  return connectionError(
    `The broker proposed a frame size of ${bytes.toLocaleString("en-US")} bytes, below the ${grouped(RABBITMQ_FRAME_MIN_BYTES)} RabbitMQ requires.`,
  );
}

/** Missed heartbeats before the read started. */
export function heartbeatsMissed(endpoint: string): ConnectionError {
  return connectionError(`${endpoint} stopped answering during the AMQP handshake.`);
}

export type ReadPhase = "queued" | "connecting" | "tls" | "handshake";

/** A read's deadline before consume-ok, naming the phase it was in; nothing is returned. */
export function readPhaseTimeout(
  phase: ReadPhase,
  context: { readonly seconds: number; readonly endpoint: string; readonly stream: string },
): TimeoutError {
  const n = context.seconds;
  const sentences: Readonly<Record<ReadPhase, string>> = {
    queued: `Waited ${n} s for a read slot; the stream was not read.`,
    connecting: `No answer from ${context.endpoint} within ${n} s.`,
    tls: `${context.endpoint} accepted the connection but did not finish the TLS handshake within ${n} s.`,
    handshake: `Waited ${n} s for the broker to start the read of stream ${quoteName(context.stream)}; nothing was read.`,
  };
  return timeoutError(sentences[phase], n * 1_000);
}

export const READ_SLOTS_FULL = "Too many stream reads are running on this Studio server; try again when one ends.";

/** A 541 before consume-ok. */
export function conversionAtConsume(stream: string): QueryError {
  return queryError(
    `The broker closed the connection (541 INTERNAL_ERROR) while starting the read of stream ${quoteName(stream)}; this can happen when the stream is deleted at that moment. Refresh the tree and read again.`,
  );
}

// =====================================================================================================================
// Stop warnings and conversion sentences; offsets are bigint and printed as decimal strings
// =====================================================================================================================

export const IDLE_WARNING = `No further message arrived within ${RABBITMQ_IDLE_MS / 1_000} s; this is not proof that the stream ends here.`;
export const NEXT_EMPTY_WARNING = `A read from "next" reads only messages published after the read started, and none arrived within ${RABBITMQ_IDLE_MS / 1_000} s.`;

/** A request a sentence quotes, its names whole and escaped, so the request parser reads it back. */
function quotedRequest(vhost: string, stream: string, from: string, limit?: number): string {
  const tail = limit === undefined ? "" : `, "limit": ${limit}`;
  return `{"vhost": ${quoteNameInRequest(vhost)}, "stream": ${quoteNameInRequest(stream)}, "from": ${from}${tail}}`;
}

/** A "last" read that stopped idle with rows: where older messages start. */
export function lastIdleWarning(vhost: string, stream: string, rows: number, firstOffset: bigint): string {
  const back = BigInt(RABBITMQ_LAST_HINT_BACKSTEP);
  const earlier = firstOffset > back ? firstOffset - back : BigInt(0);
  return `Read from "last" starts at the broker's last stored chunk, here ${counted(rows, "message", "messages")}; for older messages read ${quotedRequest(vhost, stream, `{"offset": "${earlier}"}`)}.`;
}

export function budgetWarning(offset: bigint): string {
  return `The result reached its ${capText(RABBITMQ_RESULT_BUDGET_BYTES)} limit before offset ${offset}; read again from offset ${offset}.`;
}

export function wireWarning(offset: bigint): string {
  return `The read transferred ${capText(RABBITMQ_READ_WIRE_BYTES)} before offset ${offset}, mostly bodies longer than ${grouped(RABBITMQ_BODY_PREFIX_BYTES)} bytes; read again from offset ${offset} with a smaller limit.`;
}

/** A message whose declared size alone exceeds the wire cap, its offset decoded: the read can only step past it. */
export function wireOversizeAtOffset(offset: bigint): string {
  return `The message at offset ${offset} is larger than the ${capText(RABBITMQ_READ_WIRE_BYTES)} one read may transfer, so Studio cannot show it; read from offset ${offset + BigInt(1)} to continue past it.`;
}

/** The same before its offset was decoded; null when no row was kept, so the message may be the first. */
export function wireOversizeUnknown(afterOffset: bigint | null): string {
  const where = afterOffset === null ? "at the read's start" : `after offset ${afterOffset}`;
  return `A message ${where} is larger than the ${capText(RABBITMQ_READ_WIRE_BYTES)} one read may transfer, so Studio cannot show it or name its offset.`;
}

export function serverCancelWarning(offset: bigint | null): string {
  return offset === null
    ? "The broker ended the read before delivering any message: the stream may have been deleted."
    : `The broker ended the read after offset ${offset}: the stream may have been deleted.`;
}

export function closedWarning(offset: bigint | null): string {
  return offset === null
    ? "The broker closed the connection before delivering any message."
    : `The broker closed the connection after offset ${offset}; the rows read so far are shown.`;
}

export function deadlineWarning(seconds: number, offset: bigint | null): string {
  return offset === null
    ? `The read stopped at its time limit of ${seconds} s before any message arrived.`
    : `The read stopped at its time limit of ${seconds} s after offset ${offset}; rows read so far are shown; read again from offset ${offset}.`;
}

export function cancelWarning(offset: bigint | null): string {
  return offset === null
    ? "The read was stopped before any message arrived."
    : `The read was stopped after offset ${offset}; rows read so far are shown.`;
}

export const TIMESTAMP_START_WARNING =
  "A timestamp read starts at the chunk that holds that second, so messages published shortly before it can appear. The start uses the time the broker stored the messages; the timestamp column is the publisher's own property, which can be empty or differ.";

/** A 541 after consume-ok with rows: the bad message is within the next P after the last offset delivered. */
export function conversionAfter(offset: bigint, prefetch: number, vhost: string, stream: string): string {
  const lead = `The broker closed the connection (541 INTERNAL_ERROR) after offset ${offset}: it could not convert the next message`;
  const bound =
    prefetch > 1
      ? ` to AMQP 0-9-1. The message is within the next ${prefetch} messages after offset ${offset}, and messages between may not have been delivered.`
      : ` after offset ${offset} to AMQP 0-9-1.`;
  return `${lead}${bound} Read ${quotedRequest(vhost, stream, `{"offset": "${offset + BigInt(1)}"}`, 1)} and step one offset at a time to find it; a read that returns no row stops on it.`;
}

/** A 541 after consume-ok with no row, from a numeric start S. */
export function conversionNoRowNumeric(start: bigint, prefetch: number, vhost: string, stream: string): string {
  const which = prefetch > 1 ? `one of the first ${prefetch} messages` : "the first message";
  return `The broker closed the connection (541 INTERNAL_ERROR) before delivering any message: it could not convert ${which} it would deliver from offset ${start} to AMQP 0-9-1. Offsets inside compressed batches and before the retention start are not delivered, so that message can be later than ${start}. Read ${quotedRequest(vhost, stream, `{"offset": "${start}"}`, 1)} and step forward one offset at a time: a read that ends with this note started at or before the message, and the first read that returns a row started past it.`;
}

/** A 541 after consume-ok with no row, from a keyword, `next`, timestamp or age start; `start` as Studio re-serialises it. */
export function conversionNoRowKeyword(start: string, isLast: boolean, vhost: string, stream: string): string {
  const lastHint = isLast
    ? " The stream's message count in its detail, read as an offset, is at or past the end while retention has removed nothing; a read from it ends with the 'no further message' note."
    : "";
  return `The broker closed the connection (541 INTERNAL_ERROR) before delivering any message: one of the first messages from ${start} cannot be converted to AMQP 0-9-1. Studio cannot name its offset. Read ${quotedRequest(vhost, stream, '"first"', 1)} to learn the first offset; if that read also ends with this note, the first retained message cannot be converted, and Studio cannot read past it until retention removes it, while a stream protocol client can. Then read numeric offsets with "limit": ${RABBITMQ_READ_MAX_ROWS}: a read that ends with the 541 note started at or before the message, and the note names the offset after which it stopped; a read that ends with the 'no further message' note probably started after it; a read that returns all ${RABBITMQ_READ_MAX_ROWS} rows started more than ${RABBITMQ_READ_MAX_ROWS} messages before it.${lastHint} Halve the range until the note names the message.`;
}

// =====================================================================================================================
// Rendering warnings
// =====================================================================================================================

export function timestampsOutOfRange(count: number): string {
  return count === 1
    ? "1 timestamp is outside the range a date can show and is shown as seconds since the epoch."
    : `${count} timestamps are outside the range a date can show and are shown as seconds since the epoch.`;
}

export function cellsCut(count: number): string {
  return `${counted(count, "cell was", "cells were")} cut at ${grouped(RABBITMQ_CELL_CHARS)} characters.`;
}

export function amqp10Bodies(count: number): string {
  return `${counted(count, "message was", "messages were")} published over AMQP 1.0; Studio shows their encoded bytes.`;
}

export function deepCells(count: number): string {
  return count === 1
    ? `1 cell nests deeper than ${RABBITMQ_PAYLOAD_JSON_DEPTH} levels and is shown as base64.`
    : `${count} cells nest deeper than ${RABBITMQ_PAYLOAD_JSON_DEPTH} levels and are shown as base64.`;
}

/** `kept` is the most bytes of a body the read asked for. */
export function cutBodies(count: number): string {
  return count === 1
    ? `1 payload longer than ${grouped(RABBITMQ_BODY_PREFIX_BYTES)} bytes shows its first bytes only; payload_bytes has the full size.`
    : `${count} payloads longer than ${grouped(RABBITMQ_BODY_PREFIX_BYTES)} bytes show their first bytes only; payload_bytes has the full size.`;
}
