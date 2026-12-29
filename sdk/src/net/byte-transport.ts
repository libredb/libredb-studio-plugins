/**
 * The byte request a provider reads stored objects with: one connection's byte transport, GET and HEAD to an exact
 * request target on the connection's origin, the answer returned as bytes (byte transport design 3). It sends PUT,
 * POST and DELETE only where it was built with them in `writeMethods`, so a client built without them has no way to send
 * a write.
 *
 * It shares the text transport's core (transport-core.ts), so one Agent per connection and never the global one or
 * `globalThis.fetch`, the idle socket bound, identity encoding asked for, nothing retried, a deadline or a cancel
 * destroying the socket, and no header, key, query string or body in any message hold here as they hold there. In
 * addition the byte transport:
 * - dials every socket through the lookup the caller's `lookup` source answers for the origin's host, so a package's
 *   socket egress service, which refuses link-local and metadata addresses, decides every address dialled; a refusal
 *   the lookup calls back with is the request's error by reference;
 * - reads each field of a request once, checks what it read and sends that, so a field that answers differently on a
 *   later read never changes the method, the target, the headers, the caps or the signal a request is sent with;
 * - sends a request target byte for byte as given, only after it matched the grammar below, so dot segments reach the
 *   server as written;
 * - takes a Range, or any request header, only as a name the transport was built with in `requestHeaderNames`;
 * - sends the body of a PUT or a POST as a copy of the bytes given at the call, under the content type stated with them
 *   and their length, 0 without a body; no other method carries one;
 * - ends a request whose whole answer it read before its body was written, or that carried a body and was refused, with
 *   that answer, and then destroys the socket, whose server may never read the body (bodyMayBeUnread); where the
 *   server closed the connection with the body unread, Node can fail the write before that answer is read, and the
 *   request is then a network failure;
 * - destroys the socket of a request sent with `closesConnection` once its answer is read;
 * - lets a request's `signalUntilSent` stop it only until it can be written, as the text transport does, so a write that
 *   was not sent never is, and one that was goes on to its answer;
 * - sends nothing twice, so a write that failed once its signer was called may have been carried out: the failure says
 *   that no complete answer came, and what became of the write is for the caller to say;
 * - reports a stored content-encoding in `contentEncoding`, repeated values joined with ", " as node:http joins them,
 *   and returns its bytes as received, never decoded and never refused, counted against the cap as received;
 * - with `truncateAt`, keeps the first `truncateAt` bytes of a longer body, resolves with `truncated: true`, and then
 *   destroys the socket, which is never reused, and frees its socket slot only once that socket has closed;
 * - besides `contentType`, `contentEncoding` and `retryAfter`, which every response carries whatever the selection
 *   says, returns only the response headers its `responseHeaders` selection names, read from the raw header list in
 *   received order, at most 64, 1024 characters a value and 16384 characters in all, and never Location or Set-Cookie;
 * - hands a `signer` the exact method, Host, path and query, every header the transport sets and its body's bytes, just
 *   before the request is written, and adds only the header names the signer lists; the transport sets Host itself, so
 *   the Host signed is the Host sent, while a header node:http adds on its own, such as Connection, is never shown to it;
 * - holds its connection headers to the names a request's own headers may have, so they never carry Authorization, and
 *   a signer is the only way to set it;
 * - admits a request again once every field has been read, and fails a request taken from the queue already cancelled
 *   before it is signed, so neither is sent;
 * - fails a 101 answer, with or without the upgrade headers, at once as a network failure and destroys its socket;
 * - follows no redirect, and on a refused 3xx carries its status and the selected headers in the failure's
 *   `detail.redirect`.
 *
 * Every refusal and failure is built by the caller's `failures`. The functions below that are not the factory are
 * shared with the memory byte transport of `@libredb/provider-sdk/testing`, so a test double runs the request-side and
 * answer-side rules this transport runs, never a copy of them. The constructor opens nothing; the first request opens
 * the first socket.
 */
import { answerBytes } from "./answer-bytes";
import { endpointUrl, originHost, redirectSentence } from "./endpoint";
import {
  abortFailure,
  failuresOf,
  isPositiveInteger,
  optedIn,
  type ResponseHeader,
  retryAfterOf,
  type TransportFailures,
  tooLarge,
} from "./failures";
import {
  type CheckedSigner,
  checkedConnectionHeaders,
  checkedSigner,
  HEADER_NAME,
  isContentType,
  perRequestHeaders,
  type RequestSigner,
  SIGNER_FAILED,
  signedHeaders,
} from "./headers";
import {
  admit,
  type CoreSettings,
  connectionOf,
  dispatch,
  INVALID_MAX_RESPONSE_BYTES,
  type RequestSignals,
  SWITCHED_PROTOCOLS,
  type TransportConnectionOptions,
  type TransportCore,
  transportCore,
} from "./transport-core";

/** Which response headers a byte transport hands back; checked once when the transport is built. */
export interface ResponseHeaderSelection {
  /** Exact lower-case names, at most 32. */
  readonly names: readonly string[];
  /** Lower-case name prefixes such as "x-amz-meta-", at most 8, each at least 3 characters and ending in "-". */
  readonly prefixes?: readonly string[];
}

/** A method that changes what a server stores, sent only by a transport built with it in `writeMethods`. */
export type ByteWriteMethod = "PUT" | "POST" | "DELETE";

export interface ByteTransportOptions extends TransportConnectionOptions {
  /** The writes this transport may send, checked once when it is built. Absent: none, GET and HEAD alone. */
  readonly writeMethods?: readonly ByteWriteMethod[];
  /** Absent: no response header is returned and `headers` is []. */
  readonly responseHeaders?: ResponseHeaderSelection;
  /** Absent: the request is sent unsigned, with no Authorization header, which the connection headers never carry. */
  readonly signer?: RequestSigner;
}

export interface ByteRequestTarget {
  /** Absolute; only A-Z a-z 0-9 - . _ ~ / and upper-case %XX escapes; never starting with "//". */
  readonly path: string;
  /** name=value pairs of the same characters (no "/"), joined by "&"; "" for none. */
  readonly query: string;
}

/** What a PUT or a POST writes: the bytes as they are sent, and the type they are sent under where one is stated. */
export interface ByteRequestBody {
  /** Copied when the request is made, so the caller may use its buffer again at once. */
  readonly bytes: Uint8Array;
  /**
   * A media type, visible ASCII or space, at most 1024 bytes: `application/xml`. Absent, no Content-Type is sent or
   * signed.
   */
  readonly contentType?: string;
}

export interface ByteRequest {
  /** GET or HEAD, or a write the transport was built with. */
  readonly method: "GET" | "HEAD" | ByteWriteMethod;
  readonly target: ByteRequestTarget;
  /** Names from requestHeaderNames only, values visible ASCII or space, at most 8192 bytes; a Range is one of them. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Of a PUT or a POST alone; absent, it writes no bytes and says so with a content length of 0. */
  readonly body?: ByteRequestBody;
  readonly signal: AbortSignal;
  /**
   * Stops the request as `signal` does, but only until it can be written: while it waits for one of the transport's
   * sockets, for its lookup, its connect and its TLS handshake. From then on it does nothing. `neverSent` is true of
   * the failure. For a request that its server carries out whoever still waits for the answer, as a write is: one that
   * was not sent never is, and what became of one that was is what its answer says.
   */
  readonly signalUntilSent?: AbortSignal;
  readonly maxResponseBytes: number;
  /** Keep at most this many body bytes and report the cut instead of failing; at most maxResponseBytes. */
  readonly truncateAt?: number;
  /**
   * Off when absent: close the connection once this request is answered, so the next one opens a new connection, which
   * costs it the TCP and TLS handshakes. For a request whose server is known to write bytes past the end of its answer,
   * which the next request on the connection would read as its own answer.
   */
  readonly closesConnection?: boolean;
}

export interface ByteResponse {
  readonly status: number;
  /**
   * The content-type header, the first of repeated values as node:http keeps it, cut to 1024 characters; null when
   * absent.
   */
  readonly contentType: string | null;
  /**
   * The content-encoding header, where node:http joins repeated values with ", " (two lines gzip and br read
   * "gzip, br"), cut to 64 characters; null when absent. The body is never decoded.
   */
  readonly contentEncoding: string | null;
  /** The Retry-After header, the first of repeated values, cut to 64 characters; null when absent. */
  readonly retryAfter: string | null;
  /** The selected headers in received order, duplicates kept. */
  readonly headers: readonly ResponseHeader[];
  /** True when a header was dropped or a value cut by the limits of the response-header selection. */
  readonly headersTruncated: boolean;
  readonly bytes: Buffer;
  /** True only when truncateAt stopped the body; a server that ends early is still a "network" failure with truncated. */
  readonly truncated: boolean;
}

export interface ByteTransport {
  request(request: ByteRequest): Promise<ByteResponse>;
  close(): void;
}

const WRITE_METHODS: readonly ByteWriteMethod[] = Object.freeze(["PUT", "POST", "DELETE"]);
const INVALID_WRITE_METHODS = "Invalid writeMethods: expected an array of PUT, POST and DELETE";
const METHOD_WITHOUT_BODY = "Invalid body: only a PUT or a POST carries one";
const INVALID_BODY =
  "Invalid body: expected bytes and, where a content type is given, type/subtype of visible ASCII and space, at most 1024 bytes";
const DETACHED_BODY = "Invalid body: the buffer of its bytes was transferred away, so they are no longer there to send";
const INVALID_TRUNCATE_AT = "Invalid truncateAt: expected a positive integer no greater than maxResponseBytes";
const INVALID_TARGET = "Invalid request target: expected a path and a query";
const INVALID_TARGET_PATH =
  "Invalid request path: expected an absolute path of unreserved characters, slashes and upper-case percent escapes";
const INVALID_TARGET_QUERY =
  "Invalid request query: expected name=value pairs of unreserved characters and upper-case percent escapes, joined by &";
const TARGET_TOO_LONG = "Invalid request target: the path and query exceed 16384 bytes";

/**
 * The byte request target grammar (byte transport design 3.4): exactly the output alphabet of RFC 3986 path and query
 * encoding with upper-case hex, which is SigV4's UriEncode alphabet. ASCII 0x21 to 0x7E only, so node:http's latin1
 * rewrite and its unescaped-character refusal are never reached.
 */
const TARGET_PATH = /^\/(?!\/)(?:[A-Za-z0-9._~/-]|%[0-9A-F]{2})*$/;
const TARGET_QUERY_CHARACTER = "(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})";
const TARGET_QUERY = new RegExp(
  `^(?:${TARGET_QUERY_CHARACTER}+=${TARGET_QUERY_CHARACTER}*(?:&${TARGET_QUERY_CHARACTER}+=${TARGET_QUERY_CHARACTER}*)*)?$`,
);
/** A fully escaped 1,024-byte key or prefix plus a long continuation token fits, below the servers' own path caps. */
const MAX_TARGET_LENGTH = 16384;
const MAX_CONTENT_TYPE_LENGTH = 1024;
const MAX_CONTENT_ENCODING_LENGTH = 64;
const INVALID_RESPONSE_HEADERS =
  "Invalid responseHeaders: expected at most 32 lower-case names and 8 lower-case prefixes ending in a hyphen";
const NEVER_RETURNED_LISTED = "Invalid responseHeaders: location and set-cookie are never returned";
/**
 * Never handed back, even through a prefix: a Location path or query can carry a token and its userinfo a password,
 * which is why the redirect refusal names only its origin, and Set-Cookie is session material no caller needs.
 */
const NEVER_RETURNED: readonly string[] = Object.freeze(["location", "set-cookie"]);
const MAX_SELECTED_NAMES = 32;
const MAX_SELECTED_PREFIXES = 8;
const MIN_SELECTED_PREFIX_LENGTH = 3;
/** The caps on what is returned, applied whatever header limit the runtime has (byte transport design 3.5). */
const MAX_RETURNED_HEADERS = 64;
const MAX_RETURNED_VALUE_LENGTH = 1024;
const MAX_RETURNED_TOTAL_LENGTH = 16384;

/** The methods a transport sends, checked once when it is built: GET and HEAD, then the writes it was built with. */
function methodsOf(failures: TransportFailures, writes: unknown): readonly ByteRequest["method"][] {
  if (writes === undefined) return ["GET", "HEAD"];
  // One read of the list, checked and then kept, so a list changed after the build changes nothing.
  const listed: unknown[] | undefined = Array.isArray(writes) ? Array.from(writes as unknown[]) : undefined;
  if (listed === undefined || !listed.every((method) => (WRITE_METHODS as readonly unknown[]).includes(method))) {
    throw failures.refusal(INVALID_WRITE_METHODS);
  }
  return ["GET", "HEAD", ...WRITE_METHODS.filter((method) => listed.includes(method))];
}

/** The refusal of a method the transport does not send, naming those it does. */
function invalidMethod(methods: readonly string[]): string {
  return `Invalid method: this transport sends ${methods.slice(0, -1).join(", ")} and ${methods.at(-1)} only`;
}

/** Whether a request of `method` writes a body, and so always states its length. */
function carriesBody(method: ByteRequest["method"]): boolean {
  return method === "PUT" || method === "POST";
}

/** A request's body as checked before any socket, read once: undefined when absent, else a copy of its bytes and type. */
function requestBodyOf(
  failures: TransportFailures,
  method: ByteRequest["method"],
  body: unknown,
): { readonly bytes: Buffer; readonly contentType: string | undefined } | undefined {
  if (body === undefined) return undefined;
  if (!carriesBody(method)) throw failures.refusal(METHOD_WITHOUT_BODY);
  if (typeof body !== "object" || body === null) throw failures.refusal(INVALID_BODY);
  const { bytes, contentType } = body as { readonly bytes?: unknown; readonly contentType?: unknown };
  if (!(bytes instanceof Uint8Array) || (contentType !== undefined && !isContentType(contentType))) {
    throw failures.refusal(INVALID_BODY);
  }
  // Node reads such bytes as none, and would store an empty body in their place.
  if (bytes.buffer instanceof ArrayBuffer && bytes.buffer.detached) throw failures.refusal(DETACHED_BODY);
  return { bytes: Buffer.from(bytes), contentType };
}

/**
 * The request target, read once and checked before any socket (byte transport design 3.4 and 3.8). Only a plain
 * object is read, as perRequestHeaders reads a record, so a getter on a class or a Map's entries never stand in for it.
 */
function requestTargetOf(failures: TransportFailures, target: unknown): ByteRequestTarget {
  if (typeof target !== "object" || target === null) throw failures.refusal(INVALID_TARGET);
  const prototype: unknown = Object.getPrototypeOf(target);
  if (prototype !== Object.prototype && prototype !== null) throw failures.refusal(INVALID_TARGET);
  const { path, query } = target as { readonly path?: unknown; readonly query?: unknown };
  if (typeof path !== "string" || typeof query !== "string") throw failures.refusal(INVALID_TARGET);
  if (!TARGET_PATH.test(path)) throw failures.refusal(INVALID_TARGET_PATH);
  if (!TARGET_QUERY.test(query)) throw failures.refusal(INVALID_TARGET_QUERY);
  // The bytes written as the request target: the "?" only when there is a query.
  if ((query === "" ? path.length : path.length + 1 + query.length) > MAX_TARGET_LENGTH) {
    throw failures.refusal(TARGET_TOO_LONG);
  }
  return { path, query };
}

/** The request target as written on the wire: the "?" only when there is a query. */
function pathAndQuery(target: ByteRequestTarget): string {
  return target.query === "" ? target.path : `${target.path}?${target.query}`;
}

/** A header value cut to `limit` characters, or null when absent. */
function cut(value: string | undefined, limit: number): string | null {
  return value === undefined ? null : value.slice(0, limit);
}

/** A response-header selection as checked: exact names and name prefixes, all lower case. */
interface HeaderSelection {
  readonly names: ReadonlySet<string>;
  readonly prefixes: readonly string[];
}

/** The selection, checked once when the transport is built; absent selects nothing (byte transport design 3.5). */
function responseHeaderSelectionOf(
  failures: TransportFailures,
  selection: ResponseHeaderSelection | undefined,
): HeaderSelection {
  if (selection === undefined) return { names: new Set(), prefixes: [] };
  const names: unknown = selection.names;
  const prefixes: unknown = selection.prefixes ?? [];
  if (
    !Array.isArray(names) ||
    !Array.isArray(prefixes) ||
    names.length > MAX_SELECTED_NAMES ||
    prefixes.length > MAX_SELECTED_PREFIXES ||
    !names.every((name) => typeof name === "string" && HEADER_NAME.test(name)) ||
    !prefixes.every(
      (prefix) =>
        typeof prefix === "string" &&
        HEADER_NAME.test(prefix) &&
        prefix.length >= MIN_SELECTED_PREFIX_LENGTH &&
        prefix.endsWith("-"),
    )
  ) {
    throw failures.refusal(INVALID_RESPONSE_HEADERS);
  }
  const listed = names as string[];
  if (listed.some((name) => NEVER_RETURNED.includes(name))) throw failures.refusal(NEVER_RETURNED_LISTED);
  return { names: new Set(listed), prefixes: [...(prefixes as string[])] };
}

/**
 * The selected headers of an answer, from its raw header list: node:http's joined headers join repeated x-amz-meta-*
 * values and drop repeated etag, content-type and others, where the raw list keeps every name, value and order on both
 * runtimes. Names are lower-cased here; values stay as the runtime decoded them (latin1). Location and Set-Cookie are
 * skipped whatever the selection says. Past 64 headers, or past 16384 characters of names and values, later headers
 * are dropped; a value past 1024 characters is cut; either sets the flag. Exported through the kit so the 16384 total,
 * which no runtime lets through its own header-block limit, can be tested directly.
 */
export function selectedHeaders(
  raw: readonly string[],
  selection: HeaderSelection,
): { readonly headers: ResponseHeader[]; readonly truncated: boolean } {
  const headers: ResponseHeader[] = [];
  let truncated = false;
  let total = 0;
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const name = raw[index].toLowerCase();
    if (NEVER_RETURNED.includes(name)) continue;
    if (!selection.names.has(name) && !selection.prefixes.some((prefix) => name.startsWith(prefix))) continue;
    if (headers.length === MAX_RETURNED_HEADERS) {
      truncated = true;
      break;
    }
    const received = raw[index + 1];
    const value = received.slice(0, MAX_RETURNED_VALUE_LENGTH);
    if (value.length < received.length) truncated = true;
    if (total + name.length + value.length > MAX_RETURNED_TOTAL_LENGTH) {
      truncated = true;
      break;
    }
    total += name.length + value.length;
    headers.push([name, value]);
  }
  return { headers, truncated };
}

/** One byte connection as checked when its transport is built: what every request of it reads. */
export interface ByteConnection {
  readonly failures: TransportFailures;
  /** The methods it sends: GET and HEAD, then the writes it was built with. */
  readonly methods: readonly ByteRequest["method"][];
  readonly selection: HeaderSelection;
  /** The host dialled, without an IPv6 literal's brackets. */
  readonly hostname: string;
  readonly port: number;
  /** The origin a redirect refusal resolves a Location against, so its message is the text transport's. */
  readonly origin: string;
  /**
   * The origin's, or the authority's where one is stated. Set by the transport on every request, so the Host a signer
   * signs is the Host on the wire (design 3.3).
   */
  readonly host: string;
  readonly connectionHeaders: Readonly<Record<string, string>>;
  readonly requestHeaderNames: ReadonlySet<string>;
  readonly signer: CheckedSigner | undefined;
  readonly coreSettings: CoreSettings;
}

/** A host without the brackets an IPv6 literal is written in; any other host unchanged. */
function unbracketed(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/**
 * The checks a byte transport runs when it is built, in this order: the failure factory, the write methods, the
 * response-header selection, then connectionOf's (the socket bound, the scheme and TLS, the authority, the lookup source
 * asked once with the origin's host, the connection headers and the request's header names), then the signer. Nothing is
 * built here, so a refused selection or signer builds no Agent.
 */
export function byteConnection(options: ByteTransportOptions): ByteConnection {
  const failures = failuresOf(options.failures);
  const methods = methodsOf(failures, options.writeMethods);
  const selection = responseHeaderSelectionOf(failures, options.responseHeaders);
  const { address, authorityHost, connectionHeaders, requestHeaderNames, coreSettings } = connectionOf(
    options,
    (origin) => ({
      hostname: unbracketed(origin.host),
      origin: new URL(endpointUrl(origin, "/", failures.refusal)).origin,
      host: originHost(origin, failures.refusal),
    }),
    { reportsUnreachable: false, headersOf: (headers) => checkedConnectionHeaders(failures, headers) },
  );
  // Checked against the connection's headers and the request's names, so it follows connectionOf.
  const signer =
    options.signer === undefined
      ? undefined
      : checkedSigner(failures, options.signer, connectionHeaders, requestHeaderNames);
  return {
    failures,
    methods,
    selection,
    ...address,
    host: authorityHost ?? address.host,
    port: options.origin.port,
    connectionHeaders,
    requestHeaderNames,
    signer,
    coreSettings,
  };
}

/** A byte request as it was read and checked: what is sent, never read from the caller's object again. */
export interface CheckedByteRequest {
  readonly method: ByteRequest["method"];
  readonly target: ByteRequestTarget;
  readonly perRequest: Readonly<Record<string, string>>;
  /**
   * The request's own copy of a PUT's or a POST's bytes, and their type where it states one; undefined where it was given
   * no body, and on every other method.
   */
  readonly body: { readonly bytes: Buffer; readonly contentType: string | undefined } | undefined;
  readonly signal: AbortSignal;
  readonly signalUntilSent: AbortSignal | undefined;
  readonly maxResponseBytes: number;
  readonly truncateAt: number | undefined;
  readonly closesConnection: boolean;
}

/**
 * Reads each field of `request` once and checks it before any socket, in this order: `admitted` with its signals, the
 * method, the byte cap, the cut, whether it closes its connection, the request's own headers, the body and the target,
 * then `admitted` again, since a getter in the headers, the body or the target can abort a signal or close the
 * transport after the first admission.
 */
export function checkedByteRequest(
  connection: ByteConnection,
  request: ByteRequest,
  admitted: (signals: RequestSignals) => void,
): CheckedByteRequest {
  const { failures } = connection;
  const { signal, signalUntilSent, method, maxResponseBytes, truncateAt, closesConnection: closes } = request;
  admitted({ signal, signalUntilSent });
  if (!connection.methods.includes(method)) throw failures.refusal(invalidMethod(connection.methods));
  if (!isPositiveInteger(maxResponseBytes)) throw failures.refusal(INVALID_MAX_RESPONSE_BYTES);
  if (truncateAt !== undefined && (!isPositiveInteger(truncateAt) || truncateAt > maxResponseBytes)) {
    throw failures.refusal(INVALID_TRUNCATE_AT);
  }
  const closesConnection = optedIn(failures, closes, "closesConnection");
  const perRequest = perRequestHeaders(failures, request.headers, connection.requestHeaderNames);
  const body = requestBodyOf(failures, method, request.body);
  const target = requestTargetOf(failures, request.target);
  admitted({ signal, signalUntilSent });
  return { method, target, perRequest, body, signal, signalUntilSent, maxResponseBytes, truncateAt, closesConnection };
}

/**
 * Every header one request is written with: the connection's, the request's own, Host and identity encoding, a
 * body's type and length, then the signer's, which is called here once with exactly those and the request's method, Host, path,
 * query and bytes. A signer that throws throws here; `signerFailure` is what the request is rejected with then.
 */
export function signedByteHeaders(
  connection: ByteConnection,
  checked: CheckedByteRequest,
): Readonly<Record<string, string>> {
  const { method, target, perRequest, body } = checked;
  const headers = {
    ...connection.connectionHeaders,
    ...perRequest,
    host: connection.host,
    "accept-encoding": "identity",
    ...(body?.contentType === undefined ? {} : { "content-type": body.contentType }),
    // Stated on every PUT and POST, 0 without a body, so no runtime chooses the framing and a server never waits for
    // bytes.
    ...(carriesBody(method) ? { "content-length": String(body?.bytes.length ?? 0) } : {}),
  };
  if (connection.signer === undefined) return headers;
  const signed = signedHeaders(connection.failures, connection.signer, {
    method,
    host: connection.host,
    path: target.path,
    query: target.query,
    headers: Object.freeze({ ...headers }),
    body: "",
    ...(body === undefined ? {} : { bodyBytes: body.bytes }),
  });
  return { ...headers, ...signed };
}

/** What a request whose signer threw is rejected with: the signer's own Error, or SIGNER_FAILED for anything else. */
export function signerFailure(error: unknown): Error {
  return error instanceof Error ? error : new Error(SIGNER_FAILED);
}

/** The headers of an answer as node:http joins them; only these four are read. */
export interface JoinedAnswerHeaders {
  readonly "content-type"?: string;
  readonly "content-encoding"?: string;
  readonly "retry-after"?: string;
  readonly location?: string;
}

/** Builds the response once the body is read: its bytes, and whether `truncateAt` cut it. */
export type ByteResponder = (bytes: Buffer, truncated: boolean) => ByteResponse;

/**
 * The answer's head, read before a byte of its body: a 101 refused as a network failure, the selected headers from
 * the raw list, and a 3xx refused with its status and those headers as the failure's `redirect` detail. The failure is
 * returned, for the caller to settle the request with; otherwise the function that builds the response.
 */
export function byteAnswer(
  connection: ByteConnection,
  checked: CheckedByteRequest,
  status: number,
  rawHeaders: readonly string[],
  joined: JoinedAnswerHeaders,
): Error | ByteResponder {
  const { failures } = connection;
  // A 101 without both Connection: upgrade and an Upgrade header reaches the answer rather than the upgrade event;
  // it is refused the same way.
  if (status === 101) return failures.failure("network", SWITCHED_PROTOCOLS);
  const selected = selectedHeaders(rawHeaders, connection.selection);
  const redirect = redirectSentence(
    status,
    joined.location ?? null,
    `${connection.origin}${pathAndQuery(checked.target)}`,
  );
  if (redirect !== null) {
    // Never followed; the status and the selected headers let the caller name a region.
    return failures.failure("redirect", redirect, {
      redirect: { status, headers: selected.headers, headersTruncated: selected.truncated },
    });
  }
  return (bytes, truncated) => ({
    status,
    contentType: cut(joined["content-type"], MAX_CONTENT_TYPE_LENGTH),
    contentEncoding: cut(joined["content-encoding"], MAX_CONTENT_ENCODING_LENGTH),
    retryAfter: retryAfterOf(joined["retry-after"]),
    headers: selected.headers,
    headersTruncated: selected.truncated,
    bytes,
    truncated,
  });
}

/** A body counted as it arrives against the one bound that governs memory: `truncateAt` when given, else the cap. */
export interface CappedBody {
  /** "kept" when the chunk fits, "cut" when `truncateAt` stopped the body, or the too-large failure past the cap. */
  take(chunk: Buffer): "kept" | "cut" | Error;
  /** The bytes kept so far. */
  bytes(): Buffer;
}

export function cappedBody(connection: ByteConnection, checked: CheckedByteRequest): CappedBody {
  const { maxResponseBytes, truncateAt } = checked;
  // One bound governs memory: truncateAt when given, which is never above maxResponseBytes.
  const limit = truncateAt ?? maxResponseBytes;
  const held = answerBytes();
  let received = 0;
  return {
    take(chunk) {
      if (received + chunk.length <= limit) {
        received += chunk.length;
        held.add(chunk);
        return "kept";
      }
      if (truncateAt === undefined) return tooLarge(connection.failures, maxResponseBytes);
      // The runtime picks the chunk size (Bun handed 393,110 bytes at once for a stop at 100,000), so the cut is a
      // slice of the chunk that crosses the bound.
      held.add(chunk.subarray(0, limit - received));
      received = limit;
      return "cut";
    },
    bytes: () => held.bytes(),
  };
}

/**
 * The refusals every request of a transport meets first, for a caller with no core: a closed transport, then a signal
 * already aborted.
 */
export function admitter(failures: TransportFailures, isClosed: () => boolean): (signals: RequestSignals) => void {
  return (signals) => admit({ failures, isClosed }, signals);
}

/**
 * One connection's byte transport (byte transport design 3): GET and HEAD, and the writes it was built with, to an exact
 * request target on the connection's origin, the body returned as bytes. It shares the text transport's core, so the
 * socket, proxy, TLS, cap, cancel and lookup rules exist once. The constructor opens nothing; the first request opens
 * the first socket.
 */
export function createByteTransport(options: ByteTransportOptions): ByteTransport {
  const connection = byteConnection(options);
  const { failures } = connection;
  const core: TransportCore = transportCore(connection.coreSettings);

  const exchange = (checked: CheckedByteRequest): Promise<ByteResponse> =>
    core.queue<ByteResponse>(checked, (pending) => {
      const { method, target, signal } = checked;
      let headers: Readonly<Record<string, string>>;
      // Its own try, never dispatch's: this runs from the Promise executor or from another request's release(), so a
      // throw that escaped here would leak this socket slot or end the process, and failWith would turn a signer's
      // Error into a network failure. fail() settles this request alone and frees its slot.
      try {
        headers = signedByteHeaders(connection, checked);
      } catch (error) {
        pending.fail(signerFailure(error));
        return;
      }
      // A signer that cancelled this request or closed the transport has settled it already: nothing is sent.
      if (connection.signer !== undefined && pending.settled()) return;
      dispatch(
        core,
        pending,
        () => ({
          options: {
            hostname: connection.hostname,
            port: connection.port,
            // Written by node:http byte for byte, never parsed, so dot segments reach the server as given.
            path: pathAndQuery(target),
            method,
            // host is set explicitly, so node:http adds no second one and the Host signed is the Host sent.
            headers,
          },
          ...(checked.body === undefined ? {} : { body: checked.body.bytes }),
          closesConnection: checked.closesConnection,
        }),
        (answer, status, outgoing) => {
          const respond = byteAnswer(connection, checked, status, answer.rawHeaders, answer.headers);
          if (respond instanceof Error) {
            // fail() releases the answer unread and destroys its socket, so it never returns to the pool.
            pending.fail(respond);
            return;
          }
          const body = cappedBody(connection, checked);
          answer.on("data", (chunk: Buffer) => {
            const taken = body.take(chunk);
            if (taken === "kept") return;
            if (taken instanceof Error) {
              pending.fail(taken);
              return;
            }
            // Resolve first and destroy second: after destroy neither end nor error fires, and a late event finds the
            // request settled. A destroyed socket is never reused, so the next request opens a new one, and the slot
            // is freed only once this one has closed (resolveCut). The exchange still counts the answer as unfinished
            // after this, which is harmless: only a failure reads that, and a failure after the request has settled
            // is ignored.
            if (pending.resolveCut(respond(body.bytes(), true), outgoing)) {
              answer.destroy();
              outgoing.destroy();
            }
          });
          answer.on("end", () => {
            pending.ended();
            // An end after a failure, a cancel or close() builds no answer: nothing would receive it.
            if (pending.settled()) return;
            pending.resolve(respond(body.bytes(), false));
          });
        },
      );
    });

  return {
    async request(request) {
      return exchange(checkedByteRequest(connection, request, (signals) => admit(core, signals)));
    },
    close() {
      core.close();
    },
  };
}
