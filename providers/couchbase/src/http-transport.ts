/**
 * Couchbase HTTP transport (issue #262, decisions 1, 3 and 5)
 *
 * The only implementation of the CouchbaseTransport seam. It speaks the two
 * documented REST surfaces - the Query Service (`/query/service`) and the
 * management API (`/pools/default...`) - so the provider needs no native
 * dependency of any kind. This file is the ONLY place that may mention the wire
 * envelope; a guard test fails the build if those identifiers leak out of it.
 *
 * Every request goes over the SDK's text transport (`@libredb/provider-sdk/net`), one per origin: the management
 * origin and the query origin the cluster advertises, each built on first use and shared by the editor's requests and
 * the agent's. Each is an Agent of its own whose every socket is dialled through the lookup the caller's `lookup`
 * source answers (the open passes its call's socket egress service), so the address a node name resolves to, and every
 * host the cluster advertises, is checked by Studio's egress rule before a socket is handed it, and a refusal of that
 * rule is the request's error as raised. No redirect is followed, no proxy variable is read, nothing is decompressed,
 * and an answer that is read whole is counted as it streams and refused past its byte bound:
 * `COUCHBASE_RESPONSE_CAP_BYTES` on the reads of the tree, the panels and maintenance, the caller's own on the agent's.
 * The editor's statement is read a part of the body at a time (`StatementAnswer`), with a bound for each row.
 *
 * Every request carries the caller's signal, which carries the call's deadline and any cancel and ends the wait the
 * moment it fires. The query service stops a statement whose connection was closed, a write half way too, and stops any
 * at its own `timeout`. So an editor's statement that may write is not cut by the signal once it was sent: it runs to its
 * end or to that `timeout`.
 *
 * TLS is stated from the connection's SSL / TLS mode, never defaulted: `disable` is plain http, `require` encrypts
 * without checking the certificate (a self-hosted node ships a self-signed one), and every verifying mode checks the
 * chain against the pasted authority or the runtime's trust store and the certificate against the host each origin
 * dials. An explicit `rejectUnauthorized` on the panel wins over the mode.
 */

import { promises as dns, type SrvRecord } from "node:dns";
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES, type TlsSettings } from "@libredb/provider-sdk/calls";
import {
  createLine,
  createTextTransport,
  describeFetchFailure,
  endpointUrl,
  type HttpOrigin,
  httpOrigin,
  type JsonListReader,
  jsonListReader,
  type LookupSource,
  type NetworkFailureKind,
  networkFailureKind,
  neverSent,
  type TextAnswerInParts,
  type TextTransportOptions,
  type TextTransportWithParts,
  type TlsMaterial,
  type TransportFailureDetail,
  type TransportFailureKind,
  type TransportFailures,
  type Turn,
} from "@libredb/provider-sdk/net";
import { jsonSize, parseChangesNumber, quoteUnsafeIntegers } from "@libredb/provider-sdk/values";
import { type AnswerFrame, createAnswerFrame, firstElementEnd } from "./answer-frame";
import { CouchbaseBudgetRefusal, CouchbaseConfigError, refusedAfterEnd } from "./errors";
import { quoteIdentifier } from "./keyspace";
import { onlyReads } from "./reading";
import {
  type AgentQueryOpts,
  type AgentRequestOpts,
  type CouchbaseAnswer,
  type CouchbaseEndpoint,
  CouchbaseError,
  type CouchbaseQueryResult,
  type CouchbaseRow,
  type CouchbaseScanConsistency,
  type CouchbaseStatementEnd,
  type CouchbaseTransport,
  type CouchbaseWarning,
  type OpenCouchbaseTransport,
  type QueryOpts,
  type RequestOpts,
  type StatementOpts,
} from "./transport";

// ============================================================================
// Constants
// ============================================================================

const DEFAULT_HOST = "localhost";
const DEFAULT_MANAGEMENT_PORT = 8091;
const DEFAULT_MANAGEMENT_TLS_PORT = 18091;
const DEFAULT_QUERY_PORT = 8093;
const DEFAULT_QUERY_TLS_PORT = 18093;
const QUERY_PATH = "/query/service";
const NODE_SERVICES_PATH = "/pools/default/nodeServices";
const WHOAMI_PATH = "/whoami";

/**
 * The most bytes one answer that is read whole outside the agent path may hold, and what an editor's answer may hold
 * beside its rows: 16 MiB, the cap the Qdrant, InfluxDB and Databend transports put on one answer. Past it the answer is
 * refused by name and its socket closed, so no more of it is read, and every answer that is decoded is far below the
 * longest string the runtime can build.
 */
export const COUCHBASE_RESPONSE_CAP_BYTES = 16 * 1024 * 1024;

/**
 * The most values, members and lists together, one text may hold to be parsed: what a parse takes goes by how many it
 * makes rather than by how long their text is.
 */
const MAX_VALUES = 1_000_000;

/**
 * The most lists and objects inside each other a row may be, itself counted. Studio takes no value nested deeper than
 * 256, and a row that is a list stands in the list of its row's values there.
 */
const MAX_ROW_DEPTH = 255;

const MIB = 1024 * 1024;

/**
 * The most requests one origin has in flight at once for each kind of request, each on a socket of its own; a further
 * request waits for one.
 *
 * `whole` are the tree's, the monitoring's, maintenance's and the agent's calls, which are read at once; the overview
 * panel reads several management sources together, so eight leaves room for each. `rows` are the editor's statements,
 * whose answers hold their sockets while their rows wait to be read, so they have a bound of their own and no other kind
 * stands behind them.
 *
 * That bound is also what one session takes of the server: a statement whose rows wait keeps one of the servicers of the
 * query service, and once all have one, every further `request_plus` statement of anybody waits. Measured on 8.0.2
 * Community with 2 CPUs: 32 servicers (`plus-servicers`), 31 answers waiting were not felt, and with 32 a `SELECT 1` got
 * no answer until one of them was let go.
 */
const MAX_SOCKETS = Object.freeze({ whole: 8, rows: 8 });

/**
 * How long past its own `timeout` a statement that may write is waited for. The server ends it at that time, so this is
 * for one whose server fell silent.
 */
const LAST_WORDS_MS = 5000;

/** The least time a statement that may write is sent with once it stood in line: the server stops it when that is over. */
const LEAST_WRITE_MS = 1000;

/** Capella endpoints are SRV records under this prefix. */
const SRV_PREFIX = "_couchbases._tcp.";

/** Server-side statement timeout when a caller does not set one. */
const DEFAULT_QUERY_TIMEOUT_MS = 30000;

/** Read-your-writes by default - see CouchbaseScanConsistency for why. */
const DEFAULT_SCAN_CONSISTENCY: CouchbaseScanConsistency = "request_plus";

const GENERIC_STATEMENT_FAILURE = "Couchbase rejected the statement";

/** The prefix of every failure of a request that got no answer. */
const REQUEST_FAILED = "Couchbase request failed";

const ROW_TOO_LARGE = `One row of the result is larger than ${PAGE_MAX_BYTES / MIB} MiB and cannot be read here, so the result was not read further. Select fewer fields, or a part of the largest value, for example with SUBSTR().`;
const TOO_MANY_VALUES = `Couchbase's answer holds more than ${MAX_VALUES.toLocaleString("en-US")} values in one row, or beside its rows, the most this package reads at once, so it was not read further. Select fewer fields, or a part of the largest list or object.`;
const TOO_DEEP = `Couchbase's answer holds values nested deeper than ${MAX_ROW_DEPTH} lists and objects, the row itself counted, the most this package reads, so it was not read further. Select a part of them.`;
const NOT_WHOLE = "The server's answer is not one whole JSON object, so its rows are not all";
const OUT_OF_TIME = "The statement's time ended before all of its rows were read, so the server stopped it";
const WAITED = `The statement waited for one of the ${MAX_SOCKETS.rows} results this connection reads at once to end or close`;
const UNSENT = Object.freeze({
  aborted: `${WAITED} and was cancelled before that, so it was not sent`,
  timeout: `${WAITED} and its time ended before that, so it was not sent`,
  tooLate: `${WAITED}, and less than ${LEAST_WRITE_MS / 1000} second of its time was left then, so it was not sent`,
});
/** A read of a result its caller had let go of. */
const LET_GO = "The result was closed, so no more of it is read";
/** The same words as those of the SDK's request, which any other request that is under way fails with. */
const CLOSED = "The connection was closed, so the request did not complete";
/** A statement that may write and whose rows were dropped, since the call for them or the session ended first. */
const RAN_ON = Object.freeze({
  aborted:
    "The call was cancelled after the statement was sent. The statement ran to its end, and its rows were dropped",
  timeout: "The call's time ended before the statement did. The statement ran to its end, and its rows were dropped",
  closed:
    "The connection was closed after the statement was sent. The statement ran to its end, and its rows were dropped",
});
/** What a statement that may write is told with, where it did not come to its end or nobody knows. */
const PARTLY = "The statement may have done a part of its work.";

/**
 * SQL++ codes worth retrying: request timeout, bulk KV fetch failure and the
 * CAS mismatch a concurrent mutation produces. Everything else (syntax, missing
 * index, missing privilege) needs a user fix, not another attempt.
 */
const RETRIABLE_CODES = new Set([1080, 12008, 12009]);

/**
 * The transport failures worth another attempt: the connection never opened or went away before the answer was
 * complete. A deadline, a cancel, an answer past its bound, a redirect or a refused encoding draws the same outcome
 * again, so none of them is.
 */
const RETRIABLE_FAILURES: ReadonlySet<TransportFailureKind> = new Set(["network", "tls", "unreachable"]);
/** The failures of a request that was not sent: no connection opened for it, or the server sent it elsewhere. */
const UNOPENED_FAILURES: ReadonlySet<TransportFailureKind> = new Set(["tls", "unreachable", "redirect"]);
/** How a connection fails that never opened. */
const UNOPENED: ReadonlySet<NetworkFailureKind | undefined> = new Set(["refused", "not-found"] as const);

const HTTP_MESSAGES: Record<number, string> = {
  401: "Couchbase rejected the credentials (HTTP 401): check the username and password",
  403: "Couchbase denied the request (HTTP 403): the user lacks permission for this operation",
  503: "The Couchbase query service is unavailable (HTTP 503): the node may still be warming up",
};

/** Duration units the cluster emits, expressed in milliseconds. */
const DURATION_UNITS_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3, // micro sign
  μs: 1e-3, // greek small letter mu
  ms: 1,
  s: 1000,
  m: 60000,
  h: 3600000,
};

const DURATION_PATTERN = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/g;

// ============================================================================
// Transport-level types
// ============================================================================

interface JsonResponse {
  httpCode: number;
  payload: unknown;
}

export type SrvResolver = (hostname: string) => Promise<SrvRecord[]>;

/** Builds one origin's text transport: the SDK's `createTextTransport`, or a test's recording stand-in. */
export type TextTransportFactory = (options: TextTransportOptions) => TextTransportWithParts;

/**
 * Injection points. Both default to the real implementation; tests replace them
 * rather than reaching for `mock.module()`, which is process-wide in bun.
 *
 * `resolveSrv` resolves a Capella endpoint's SRV name (node:dns's `resolveSrv` by default). It asks the system's
 * resolver for a record and dials nothing toward the cluster: the host it answers is dialled like any other, through
 * the egress lookup, which checks the address that host resolves to.
 */
export interface CouchbaseHttpTransportDeps {
  resolveSrv?: SrvResolver;
  createTextTransport?: TextTransportFactory;
}

interface NodeServicesEntry {
  hostname?: string;
  services?: Record<string, number | undefined>;
  alternateAddresses?: { external?: { hostname?: string; ports?: Record<string, number | undefined> } };
}

interface NodeServicesPayload {
  nodesExt?: NodeServicesEntry[];
}

// ============================================================================
// Pure helpers
// ============================================================================

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * A JSON text as values, once it is known to make no more of them than `MAX_VALUES`, in no more than `depth` lists and
 * objects.
 *
 * `quoteUnsafeIntegers` runs first because a document's number reaches this
 * process as the UNQUOTED literal it was stored as: measured on 8.0.2 CE, a
 * document holding 9007199254740993 came back from a plain JSON.parse as
 * 9007199254740992, in the grid and in every export, with no error. Quoted, it
 * arrives as its exact digits, the way Druid's transport hands one over. Every
 * other body passes through untouched, since the counts and sizes this provider
 * reads from the REST API all sit far inside the safe range. `parseChangesNumber` tells of nearly every text, in a
 * fraction of the time, that it has no such number.
 *
 * @throws {CouchbaseBudgetRefusal} For a text of more values or a deeper one.
 * @throws {SyntaxError} For a text that is not JSON.
 */
function parseExactly(text: string, depth: number): unknown {
  refusePastBounds(text, depth);
  return asValues(text);
}

/** @throws {CouchbaseBudgetRefusal} For a text of more than `MAX_VALUES` values, or in more than `depth` lists and objects. */
function refusePastBounds(text: string, depth: number): void {
  const { over } = jsonSize(text, { parts: MAX_VALUES, depth });
  if (over !== undefined) {
    throw new CouchbaseBudgetRefusal(over === "parts" ? TOO_MANY_VALUES : TOO_DEEP, "byte-budget-refusal");
  }
}

/**
 * The rows in the list `text`, each held to the bounds by itself. The rows after the first one came whole in one part of
 * the body, which is far below the bound, so they are only counted apart from it.
 */
function parseRows(text: string): unknown {
  const depth = MAX_ROW_DEPTH + 1;
  if (jsonSize(text, { parts: MAX_VALUES, depth }).over === undefined) return asValues(text);
  const end = firstElementEnd(text);
  refusePastBounds(`${text.slice(0, end)}]`, depth);
  refusePastBounds(`[${text.slice(end + 1)}`, depth);
  return asValues(text);
}

const asValues = (text: string): unknown =>
  JSON.parse(parseChangesNumber(text) ? quoteUnsafeIntegers(text) : text) as unknown;

/** The body as JSON, or null when it is not JSON at all. */
function parseJsonBody(text: string): unknown {
  try {
    // The rows of an answer stand in a list of an object.
    return parseExactly(text, MAX_ROW_DEPTH + 2);
  } catch (error) {
    if (error instanceof CouchbaseBudgetRefusal) throw error;
    return null;
  }
}

function readMessage(record: Record<string, unknown>, fallback: string): string {
  if (typeof record.msg === "string") return record.msg;
  if (typeof record.message === "string") return record.message;
  return fallback;
}

/**
 * Parse a Go-style duration ("1.234ms", "1.5s", "2m30s") into milliseconds.
 * Anything unparsable counts as zero rather than NaN.
 */
function parseDurationMs(value: unknown): number {
  if (typeof value !== "string") return 0;
  let total = 0;
  for (const match of value.matchAll(DURATION_PATTERN)) {
    total += Number.parseFloat(match[1]) * DURATION_UNITS_MS[match[2]];
  }
  return total;
}

/**
 * Column names for a statement, or null when the source cannot tell.
 * `SELECT *` advertises a single wildcard, so the caller derives columns from
 * the rows instead of trusting it.
 */
function fieldNamesFromSignature(value: unknown): string[] | null {
  const record = asRecord(value);
  if (!record) return null;
  const keys = Object.keys(record);
  // A wildcard key means the signature does not describe the actual row shape:
  // `SELECT *` signs as { "*": "*" }, and `SELECT META(u).id AS __id, u.*` signs
  // as { id: "json", "*": "*" }. Returning those keys would name a literal "*"
  // column and hide every field the wildcard expanded to, so the caller derives
  // the field list from the rows instead.
  if (keys.includes("*")) return null;
  return keys;
}

function toWarnings(value: unknown): CouchbaseWarning[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const record = asRecord(entry) ?? {};
    return {
      message: readMessage(record, ""),
      // Left out entirely when the entry reported none, rather than defaulted:
      // the code is shown to the user now (#273) and 0 is a code the cluster can
      // genuinely send.
      ...(typeof record.code === "number" ? { code: record.code } : {}),
    };
  });
}

function toStatementEnd(record: Record<string, unknown>): CouchbaseStatementEnd {
  const metrics = asRecord(record.metrics) ?? {};
  const duration = typeof metrics.executionTime === "string" ? metrics.executionTime : metrics.elapsedTime;

  return {
    executionTimeMs: parseDurationMs(duration),
    mutationCount: typeof metrics.mutationCount === "number" ? metrics.mutationCount : 0,
    warnings: toWarnings(record.warnings),
  };
}

function toQueryResult(payload: unknown): CouchbaseQueryResult {
  const record = asRecord(payload) ?? {};
  return {
    rows: Array.isArray(record.results) ? (record.results as CouchbaseRow[]) : [],
    fieldNames: fieldNamesFromSignature(record.signature),
    ...toStatementEnd(record),
  };
}

/**
 * A failed statement can arrive inside a 200 response, so the payload is
 * inspected BEFORE the HTTP code (decision 5). Skipping this reports a syntax
 * error as "0 rows".
 */
function payloadError(payload: unknown): CouchbaseError | null {
  const record = asRecord(payload);
  if (!record) return null;

  const errors = Array.isArray(record.errors) ? record.errors : [];
  const first = asRecord(errors[0]);
  if (first) {
    const code = typeof first.code === "number" ? first.code : 0;
    return new CouchbaseError(readMessage(first, GENERIC_STATEMENT_FAILURE), code, RETRIABLE_CODES.has(code));
  }

  if (record.status === "errors") return new CouchbaseError(GENERIC_STATEMENT_FAILURE, 0, false);
  return null;
}

/**
 * An answer of the query service that does not say `success`, or null where it does. Measured on 8.0.2: every statement
 * that ran to its end says so, a query, a write, a definition and an EXPLAIN alike, and one that somebody ended by
 * Cancel Request says `stopped`, with the rows it had come to and no error.
 */
function statusError(payload: unknown): CouchbaseError | null {
  const status = asRecord(payload)?.status;
  if (status === "success") return null;
  const named = typeof status === "string" ? `the status "${status.slice(0, 100)}"` : "no status";
  return new CouchbaseError(
    `Couchbase ended the statement with ${named}, so its rows are not the whole result`,
    0,
    false,
    status === "timeout" ? "timeout" : undefined,
  );
}

function httpError(httpCode: number, ending: string): CouchbaseError {
  return new CouchbaseError(
    `${HTTP_MESSAGES[httpCode] ?? `Couchbase request failed with HTTP ${httpCode}`}${ending}`,
    httpCode,
    httpCode >= 500,
  );
}

const isSuccess = (httpCode: number): boolean => httpCode >= 200 && httpCode < 300;

/** An HTTP status of its own says how a request that may write ended only where it refused it (`4xx`). */
function throwIfFailed(response: JsonResponse, mayWrite = false): void {
  const failure = payloadError(response.payload);
  if (failure) throw failure;
  const { httpCode } = response;
  if (!isSuccess(httpCode)) throw httpError(httpCode, mayWrite && httpCode >= 500 ? `. ${PARTLY}` : "");
}

/** `throwIfFailed` for an answer of the query service, which also says how the statement ended. */
function throwIfNotWhole(response: JsonResponse, mayWrite: boolean): void {
  throwIfFailed(response, mayWrite);
  const failure = statusError(response.payload);
  if (failure !== null) throw mayWrite ? partlyDone(failure) : failure;
}

/** The refusal every origin, URL and transport option of this module is built with. */
const refusal = (message: string): Error => new CouchbaseConfigError(message);

/**
 * The SDK request's failures, built as the seam's own `CouchbaseError` carrying the SDK's failure kind (`failure`), so
 * the provider tells a deadline, a cancel and an answer past its bound apart from a connection fault without reading a
 * sentence:
 *
 * - a refused option or request is a `CouchbaseConfigError`, raised before any socket;
 * - a redirect is the SDK's sentence alone, naming the status and the target's origin;
 * - a TLS or network failure read from what the runtime raised is worded by `describeFetchFailure` over that error, as
 *   the legacy provider's `fetch` failures were;
 * - a deadline while the socket was still connecting names the endpoint and the wait, and is of the same kind as a
 *   connection the host refused or whose name was not found (`unreachable`): nothing was sent;
 * - any other failure (a deadline, a cancel, an answer past its bound, an answer the server cut short, a 101 that
 *   switched protocols) carries the SDK's sentence after the prefix.
 *
 * Only a connection fault is retriable (`RETRIABLE_FAILURES`). The code is 0: no cluster code exists for a request
 * that got no answer.
 */
function couchbaseFailures(originUrl: string): TransportFailures {
  const failed = (kind: TransportFailureKind, sentence: string) =>
    new CouchbaseError(`${REQUEST_FAILED}: ${sentence}`, 0, RETRIABLE_FAILURES.has(kind), kind);
  return {
    refusal,
    failure: (kind: TransportFailureKind, message: string, detail?: TransportFailureDetail) => {
      if (kind === "redirect") return new CouchbaseError(message, 0, false, kind);
      if ((kind === "tls" || kind === "network") && detail?.cause !== undefined && detail.truncated !== true) {
        const isUnopened = kind === "network" && UNOPENED.has(networkFailureKind(detail.cause));
        return failed(isUnopened ? "unreachable" : kind, describeFetchFailure(detail.cause, originUrl));
      }
      return failed(kind, message);
    },
    unreachable: (endpoint, waitedMs) => failed("unreachable", `${endpoint} could not be reached within ${waitedMs}ms`),
  };
}

/**
 * The verification the SSL / TLS mode states, or null for plain http: `require` encrypts without checking - a
 * self-hosted node ships a self-signed certificate - while every other mode verifies, `verify-system` against the
 * runtime's own trust store, which is what a Capella endpoint needs and all it needs (D26). An explicit flag always
 * wins. The identity is added per origin (`tlsFor`).
 */
function statedTls(tls: TlsSettings | undefined): Omit<TlsMaterial, "identity"> | null {
  if (tls === undefined || tls.mode === "disable") return null;
  return {
    rejectUnauthorized: tls.rejectUnauthorized ?? tls.mode !== "require",
    ...(tls.caCert === undefined ? {} : { ca: Buffer.from(tls.caCert) }),
    ...(tls.clientCert === undefined ? {} : { cert: Buffer.from(tls.clientCert) }),
    ...(tls.clientKey === undefined ? {} : { key: Buffer.from(tls.clientKey) }),
  };
}

// ============================================================================
// An answer read as it is asked for
// ============================================================================

/** What ends the request of a statement: `cut` at any time, `unsent` only as long as it was not sent. */
interface StatementStops {
  readonly cut: AbortSignal;
  readonly unsent: AbortSignal;
}

/** A statement that was sent: its answer, and when the server's limit for it has passed, by `performance.now()`. */
interface SentStatement {
  readonly body: TextAnswerInParts;
  readonly endsAt: number;
}

/** What an answer asks of the session it runs on. */
interface AnswerCalls {
  /** Sends the statement once its turn came, and answers once the headers of its answer came. */
  readonly send: (stops: StatementStops) => Promise<SentStatement>;
  /** The statement is over: it ended, it failed, or it was stopped. */
  readonly over: () => void;
}

/** `error`, told with what a statement that may write and was sent can have left. A code is the server's own word. */
const partlyDone = (error: unknown): unknown =>
  error instanceof CouchbaseError && error.code === 0
    ? new CouchbaseError(`${error.message}. ${PARTLY}`, 0, error.retriable, error.failure)
    : error;

/**
 * Whether a request that failed with `error` never left: its signal stopped it before that, or no connection opened for
 * it. Of any other failure it is not known, and the server may have begun what the request asks for.
 */
const neverLeft = (error: unknown): boolean =>
  neverSent(error) ||
  (error instanceof CouchbaseError && error.failure !== undefined && UNOPENED_FAILURES.has(error.failure));

const failed = (sentence: string, retriable: boolean, failure: TransportFailureKind): CouchbaseError =>
  new CouchbaseError(`${REQUEST_FAILED}: ${sentence}`, 0, retriable, failure);

/** The failure of a statement that left the line before it was sent. */
class UnsentError extends CouchbaseError {
  constructor(sentence: string, failure: "timeout" | "aborted") {
    super(`${REQUEST_FAILED}: ${sentence}`, 0, false, failure);
    // `CouchbaseError` sets its own.
    Object.setPrototypeOf(this, UnsentError.prototype);
  }
}

/** Whether a signal was aborted by its time or by somebody. */
const kindOfAbort = ({ reason }: AbortSignal): "timeout" | "aborted" =>
  reason instanceof DOMException && reason.name === "TimeoutError" ? "timeout" : "aborted";

/**
 * One statement and its answer, sent with the first read and read a part of the body at a time.
 *
 * The body is one JSON object with the rows in its list `results`, the signature before them and everything that says how
 * the statement ended behind them: an error of the statement also comes there, under HTTP 200 and after rows. So the end
 * is read with the last rows, and an answer has `ended` only once it said that all went well and every row was read.
 *
 * A row is read once it ended, and nothing but the row that has not ended and what stands beside the rows is held. The
 * answer of a statement that may write is always read to its end. Where its rows are not wanted any more, or one of them
 * is past a bound, only its frame is kept from then on (`answer-frame.ts`).
 */
class StatementAnswer implements CouchbaseAnswer {
  ended = false;
  fieldNames: string[] | null = null;
  end: CouchbaseStatementEnd | null = null;
  rowCount = 0;
  rowBytes = 0;
  nextRowBytes: number | undefined;
  hasTextItems = false;

  /** The reader of the rows, until they are only dropped. */
  private reader: JsonListReader | undefined = jsonListReader("results", parseRows);
  /** Of a statement that may write, what stands around its rows. */
  private readonly frame: AnswerFrame | undefined;
  private readonly cut = new AbortController();
  private readonly unsent = new AbortController();
  private sent: SentStatement | undefined;
  private bytes = 0;
  /** Whether the signature was read, which stands before the list of rows. */
  private isListed = false;
  /** Whether the unfinished row was said to be a large one. */
  private isAnnounced = false;
  /** Whether the statement ended well, whatever became of its rows. */
  private isOver = false;
  /** Why a row of a statement that may write was not read. It is told once the statement ended. */
  private refused: CouchbaseBudgetRefusal | undefined;
  /** Settles, whatever becomes of it, with the last read. It holds no rows. */
  private reading: Promise<void> = Promise.resolve();
  /** Why nothing more is read, once the statement failed, was stopped or lost rows. Every read after that fails with it. */
  private failure: { readonly reason: unknown } | undefined;
  /** The reading to the end of a statement whose rows nobody wants any more, and what a caller for them is told. */
  private draining: Promise<void> | undefined;
  private unwanted = failed(LET_GO, false, "aborted");
  /** What a statement that was not sent failed with, where it is not what its request says. */
  private unsentWhy: CouchbaseError | undefined;
  /** Whether the end is stated also where rows were dropped: to the one who closed the answer, who read as many as asked. */
  private isEndStated = true;

  constructor(
    private readonly calls: AnswerCalls,
    readonly readsOnly: boolean,
  ) {
    this.frame = readsOnly ? undefined : createAnswerFrame();
  }

  async read(): Promise<readonly unknown[]> {
    await this.draining;
    return this.next();
  }

  close(): Promise<void> {
    return this.stop();
  }

  /**
   * Lets go of the rows for another reason than that their reader has enough: `why` is what a read that still asks for
   * them is told, and `unsentWhy` one whose statement was not sent, in the place of what its request failed with.
   */
  drop(why: CouchbaseError, unsentWhy?: CouchbaseError): Promise<void> {
    if (this.isOver || this.draining !== undefined) return this.stop();
    this.unwanted = why;
    this.unsentWhy = unsentWhy;
    this.isEndStated = false;
    return this.stop();
  }

  private stop(): Promise<void> {
    if (this.isOver) return Promise.resolve();
    if (this.draining !== undefined) return this.draining;
    // Before anything is waited for, so that no place another statement leaves is taken for this one.
    this.unsent.abort();
    if (this.readsOnly) {
      this.over(this.unwanted);
      return Promise.resolve();
    }
    this.draining = this.drain();
    return this.draining;
  }

  private async drain(): Promise<void> {
    // The rows of a read that is under way go to whoever asked for them.
    await this.reading;
    if (!this.isOver) this.reader = undefined;
    while (!this.isOver) {
      // oxlint-disable-next-line no-await-in-loop -- each read takes the part of the body after the one before.
      await this.next();
    }
  }

  private next(): Promise<readonly unknown[]> {
    if (this.failure !== undefined) return Promise.reject(this.failure.reason);
    if (this.isOver) return Promise.resolve([]);
    this.nextRowBytes = undefined;
    const rows = this.step().catch((error: unknown) => {
      throw this.over(this.told(error));
    });
    this.reading = rows.then(
      () => {},
      () => {},
    );
    return rows;
  }

  /** The statement ended by `reason`, or by the one before it, which is answered. */
  private over(reason: unknown): unknown {
    this.failure ??= { reason };
    this.sent?.body.close();
    this.cut.abort();
    this.calls.over();
    return this.failure.reason;
  }

  private told(error: unknown): unknown {
    if (this.unsent.signal.aborted && (error instanceof UnsentError || neverSent(error))) {
      return this.unsentWhy ?? error;
    }
    // The server says nothing of a time that ended while it wrote rows: it closes the connection.
    if (this.sent === undefined) return error;
    const isCut = error instanceof CouchbaseError && error.failure === "network";
    const why = isCut && performance.now() >= this.sent.endsAt ? failed(OUT_OF_TIME, false, "timeout") : error;
    return this.readsOnly ? why : partlyDone(why);
  }

  /** Reads on by one part of the body, and to its end once the object is whole or its rows are only dropped. */
  private async step(): Promise<readonly unknown[]> {
    const { body } = (this.sent ??= await this.begun());
    const rows = await body.read().then((part) => this.take(part));
    while (!this.isOver && (this.refused !== undefined || (this.reader ?? this.frame)?.end() !== null)) {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other, as the body gives them.
      await body.read().then((part) => this.take(part));
    }
    if (this.refused !== undefined) throw refusedAfterEnd(this.refused);
    return rows;
  }

  /** Sends the statement, and answers its body where it is that of a success: any other is read whole. */
  private async begun(): Promise<SentStatement> {
    const sent = await this.calls.send({ cut: this.cut.signal, unsent: this.unsent.signal });
    if (!isSuccess(sent.body.status)) {
      const text = await sent.body.rest(COUCHBASE_RESPONSE_CAP_BYTES).catch((error: unknown) => {
        throw this.readsOnly ? error : partlyDone(error);
      });
      throwIfFailed({ httpCode: sent.body.status, payload: parseJsonBody(text) }, !this.readsOnly);
    }
    return sent;
  }

  private take(part: Buffer | null): readonly unknown[] {
    if (part === null) {
      this.finish();
      return [];
    }
    this.frame?.take(part);
    let rows: readonly unknown[] = [];
    if (this.reader !== undefined) {
      try {
        rows = this.rowsOf(part, this.reader);
      } catch (error) {
        // The server stops a write whose connection is closed, so the rest of its answer is read without its rows.
        if (this.frame === undefined || !(error instanceof CouchbaseBudgetRefusal)) throw error;
        this.refused = error;
        this.reader = undefined;
      }
    }
    if ((this.reader ?? this.frame)!.rest > COUCHBASE_RESPONSE_CAP_BYTES) {
      throw failed(
        `The response exceeded the ${COUCHBASE_RESPONSE_CAP_BYTES}-byte limit for one response, so it was not read to the end`,
        false,
        "too-large",
      );
    }
    return rows;
  }

  /** The rows that ended in `part`, which is read up to the bound of a row and then past it, so that it is exact. */
  private rowsOf(part: Buffer, reader: JsonListReader): readonly unknown[] {
    const rows: unknown[] = [];
    for (let at = 0; at < part.length;) {
      const end = at + PAGE_MAX_BYTES + 1 - reader.unfinished;
      for (const row of elementsOf(reader, part.subarray(at, end))) rows.push(row);
      if (reader.unfinished > PAGE_MAX_BYTES) throw new CouchbaseBudgetRefusal(ROW_TOO_LARGE, "byte-budget-refusal");
      at = end;
    }
    const head = this.isListed ? null : reader.head();
    if (head !== null) {
      this.isListed = true;
      this.fieldNames = fieldNamesFromSignature(asRecord(parseJsonBody(head))?.signature);
    }
    this.bytes += part.length;
    this.rowBytes = this.bytes - reader.rest - reader.unfinished;
    this.rowCount += rows.length;
    this.hasTextItems = reader.textPlaces.size > 0;
    if (rows.length > 0) this.isAnnounced = false;
    if (!this.isAnnounced && reader.unfinished >= BATCH_MAX_BYTES) {
      this.isAnnounced = true;
      this.nextRowBytes = PAGE_MAX_BYTES;
    }
    return rows;
  }

  /** The body ended: with what the statement's end says, or before it was whole. */
  private finish(): void {
    const text = (this.reader ?? this.frame)!.end();
    const payload = text === null ? null : asRecord(parseJsonBody(text));
    if (payload === null) throw failed(NOT_WHOLE, true, "network");
    const failure = payloadError(payload) ?? statusError(payload);
    if (failure !== null) throw failure;
    this.isOver = true;
    if (this.refused === undefined) this.closeRows(payload);
    this.calls.over();
  }

  /** Says the end of a statement that ended well, and to a read after it that rows were dropped, where any were. */
  private closeRows(payload: Record<string, unknown>): void {
    const isEveryRowRead = this.reader !== undefined || this.frame!.rows === this.rowCount;
    this.ended = isEveryRowRead;
    if (!isEveryRowRead) this.failure = { reason: this.unwanted };
    if (!isEveryRowRead && !this.isEndStated) return;
    this.end = toStatementEnd(payload);
    if (this.frame !== undefined) this.rowCount = this.frame.rows;
  }
}

/** The elements that ended in `piece`, where it is JSON so far. */
function elementsOf(reader: JsonListReader, piece: Buffer): readonly unknown[] {
  try {
    return reader.take(piece);
  } catch (error) {
    throw error instanceof SyntaxError ? failed(NOT_WHOLE, true, "network") : error;
  }
}

// ============================================================================
// Transport
// ============================================================================

export class CouchbaseHttpTransport implements CouchbaseTransport {
  public readonly kind = "http" as const;

  private readonly host: string;
  private readonly explicitPort: number | undefined;
  private readonly managementPort: number;
  private readonly scheme: "http" | "https";
  private readonly tls: Omit<TlsMaterial, "identity"> | null;
  private readonly authorization: string;
  private readonly lookup: LookupSource;
  private readonly resolveSrv: SrvResolver;
  private readonly createTextTransport: TextTransportFactory;
  /** `default:<bucket>`, or undefined when the connection pins no bucket. */
  private readonly queryContext: string | undefined;

  // The in-flight promise is cached, not just its value: concurrent requests on a
  // fresh transport would otherwise each run their own lookup round-trip.
  private hostLookup: Promise<string> | null = null;
  private queryOriginLookup: Promise<HttpOrigin> | null = null;
  /**
   * One text transport for each origin and kind of request (`MAX_SOCKETS`), built on first use; all closed and forgotten
   * by close().
   */
  private readonly transports: Readonly<Record<keyof typeof MAX_SOCKETS, Map<string, TextTransportWithParts>>> = {
    whole: new Map(),
    rows: new Map(),
  };
  /** The editor's statements, which are sent once there is a socket for their rows. */
  private readonly line = createLine(MAX_SOCKETS.rows);
  /** The answers that are not over. */
  private readonly answers = new Set<StatementAnswer>();

  /**
   * `lookup` is the source of the lookup every socket dials through: the open passes its call's socket egress service,
   * `(host) => ctx.socketEgress.lookup(host)`. `deps` is a test's seam. The constructor opens nothing.
   *
   * @throws {CouchbaseConfigError} For a host or port that is not one, before anything is built or sent.
   */
  constructor(endpoint: CouchbaseEndpoint, lookup: LookupSource, deps: CouchbaseHttpTransportDeps = {}) {
    this.host = endpoint.host ?? DEFAULT_HOST;
    this.explicitPort = endpoint.port;
    this.tls = statedTls(endpoint.tls);
    this.scheme = this.tls ? "https" : "http";
    this.managementPort = endpoint.port ?? (this.tls ? DEFAULT_MANAGEMENT_TLS_PORT : DEFAULT_MANAGEMENT_PORT);
    // Validated now so a bad host or port is refused before any lookup or request.
    // Every URL is built through the same check again, because the host that is
    // finally used may come from an SRV record or from the cluster itself.
    httpOrigin(this.scheme, this.host, this.managementPort, refusal);
    this.authorization = `Basic ${Buffer.from(`${endpoint.user ?? ""}:${endpoint.password ?? ""}`).toString("base64")}`;
    this.lookup = lookup;
    this.resolveSrv = deps.resolveSrv ?? dns.resolveSrv.bind(dns);
    this.createTextTransport = deps.createTextTransport ?? createTextTransport;
    this.queryContext = endpoint.bucket ? `default:${quoteIdentifier(endpoint.bucket)}` : undefined;
  }

  public async query(stmt: string, o: QueryOpts): Promise<CouchbaseQueryResult> {
    const origin = await this.getQueryOrigin(o.signal, COUCHBASE_RESPONSE_CAP_BYTES);
    const body = this.statementBody(stmt, o);
    const response = await this.send(origin, "POST", QUERY_PATH, o.signal, COUCHBASE_RESPONSE_CAP_BYTES, body);
    throwIfNotWhole(response, !onlyReads(stmt));
    return toQueryResult(response.payload);
  }

  public start(stmt: string, o: StatementOpts): CouchbaseAnswer {
    // One that may write is not cut by the call's signal once it was sent: the server would stop it half way.
    const unwanted = (): void => {
      const kind = kindOfAbort(o.signal);
      // What it fails with is told to whoever reads it. One that was not sent says so itself, by its request's failure.
      void answer.drop(new CouchbaseError(RAN_ON[kind], 0, false, kind)).catch(() => {});
    };
    let turn: Turn | undefined;
    const answer = new StatementAnswer(
      {
        send: async ({ cut, unsent }) => {
          const untilSent = AbortSignal.any([o.signal, unsent]);
          turn = await this.line.enter(untilSent).catch(() => {
            const kind = kindOfAbort(untilSent);
            throw new UnsentError(UNSENT[kind], kind);
          });
          const origin = await this.getQueryOrigin(o.signal, COUCHBASE_RESPONSE_CAP_BYTES);
          // What the call has left now is the limit the server is given, and counts from when it gets the statement.
          const timeoutMs = Math.max(1, Math.round(o.deadline - Date.now()));
          if (!o.readsOnly && turn.waited && timeoutMs < LEAST_WRITE_MS) {
            throw new UnsentError(UNSENT.tooLate, "timeout");
          }
          const endsAt = performance.now() + timeoutMs;
          // The connection may take as long as the call has left, and only then does the server's limit begin.
          const lastWords = AbortSignal.timeout(Math.min(2 * timeoutMs + LAST_WORDS_MS, 2 ** 31 - 1));
          const sending = this.transportFor(origin, "rows").requestInParts({
            method: "POST",
            url: endpointUrl(origin, QUERY_PATH, refusal),
            body: JSON.stringify(this.statementBody(stmt, { timeoutMs })),
            signal: AbortSignal.any([cut, o.readsOnly ? o.signal : lastWords]),
            signalUntilSent: untilSent,
          });
          const body = await sending.catch((error: unknown) => {
            throw o.readsOnly || neverLeft(error) ? error : partlyDone(error);
          });
          return { body, endsAt };
        },
        over: () => {
          turn?.leave();
          this.answers.delete(answer);
          o.signal.removeEventListener("abort", unwanted);
        },
      },
      o.readsOnly,
    );
    this.answers.add(answer);
    if (!o.readsOnly) o.signal.addEventListener("abort", unwanted, { once: true });
    return answer;
  }

  /** What `stmt` is sent with, for an answer read whole and for one read as it is asked for. */
  private statementBody(stmt: string, o: Omit<QueryOpts, "signal">): Record<string, unknown> {
    const body: Record<string, unknown> = {
      statement: stmt,
      timeout: `${o.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS}ms`,
      metrics: true,
      scan_consistency: o.scanConsistency ?? DEFAULT_SCAN_CONSISTENCY,
    };
    // The bucket is pinned by the connection, so the schema explorer shows a
    // collection as `scope.collection`. SQL++ reads a bare two-part name as
    // bucket.collection, which would send `inventory.hotel` looking for a BUCKET
    // named inventory. Pinning the query context to the connection's bucket makes
    // the displayed name directly runnable, and leaves fully qualified three-part
    // paths resolving exactly as before.
    if (this.queryContext) body.query_context = this.queryContext;
    if (o.args && o.args.length > 0) body.args = o.args;
    if (o.readonly !== undefined) body.readonly = o.readonly;
    if (o.profile !== undefined) body.profile = o.profile;
    return body;
  }

  public async manage<T>(path: string, o: RequestOpts): Promise<T> {
    return (await this.read(path, o.signal, COUCHBASE_RESPONSE_CAP_BYTES)) as T;
  }

  public async agentQuery(stmt: string, o: AgentQueryOpts): Promise<CouchbaseQueryResult> {
    const origin = await this.getQueryOrigin(o.signal, o.maxResponseBytes);
    // Every field the statement runs with, in this order and nothing else: no args, no transaction id, no prepared
    // name, so nothing one request sets reaches the next.
    const body: Record<string, unknown> = {
      statement: stmt,
      timeout: `${o.timeoutMs}ms`,
      readonly: o.readonly,
      scan_consistency: DEFAULT_SCAN_CONSISTENCY,
    };
    if (this.queryContext) body.query_context = this.queryContext;
    const response = await this.send(origin, "POST", QUERY_PATH, o.signal, o.maxResponseBytes, body);
    throwIfNotWhole(response, !o.readonly);
    return toQueryResult(response.payload);
  }

  public async whoami(o: AgentRequestOpts): Promise<unknown> {
    return this.read(WHOAMI_PATH, o.signal, o.maxResponseBytes);
  }

  public async close(): Promise<void> {
    const closed = failed(CLOSED, false, "aborted");
    const ranOn = new CouchbaseError(RAN_ON.closed, 0, false, "aborted");
    // Each of them at once, before the first one lets go of a socket that another one waits for.
    const ends = [...this.answers].map((answer) => answer.drop(answer.readsOnly ? closed : ranOn, closed));
    this.closeTransports("whole");
    // What one of them fails with is told to whoever reads it.
    await Promise.allSettled(ends);
    this.hostLookup = null;
    this.queryOriginLookup = null;
    this.closeTransports("rows");
  }

  // --------------------------------------------------------------------------
  // Internals
  // --------------------------------------------------------------------------

  private closeTransports(kind: keyof typeof MAX_SOCKETS): void {
    for (const transport of this.transports[kind].values()) transport.close();
    this.transports[kind].clear();
  }

  /** A management read: GET `path` on the management origin, its answer's JSON once the answer is not a failure. */
  private async read(path: string, signal: AbortSignal, maxResponseBytes: number): Promise<unknown> {
    const origin = httpOrigin(this.scheme, await this.getHost(), this.managementPort, refusal);
    const response = await this.send(origin, "GET", path, signal, maxResponseBytes);
    throwIfFailed(response);
    return response.payload;
  }

  /** One request on `origin`'s transport, its answer's status and its body's JSON, or null for a body that is not JSON. */
  private async send(
    origin: HttpOrigin,
    method: "GET" | "POST",
    path: string,
    signal: AbortSignal,
    maxResponseBytes: number,
    body?: Record<string, unknown>,
  ): Promise<JsonResponse> {
    const response = await this.transportFor(origin, "whole").request({
      method,
      url: endpointUrl(origin, path, refusal),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
      maxResponseBytes,
    });
    return { httpCode: response.status, payload: parseJsonBody(response.text) };
  }

  /**
   * `origin`'s text transport for requests of `kind`, built on first use with the connection's credential, the TLS the
   * mode states checked against the origin's own host, and the lookup source. Building it asks the source for the
   * origin's host, so a host Studio's egress rule refuses is refused here, before any socket, and nothing is kept for it.
   */
  private transportFor(origin: HttpOrigin, kind: keyof typeof MAX_SOCKETS): TextTransportWithParts {
    const key = endpointUrl(origin, "/", refusal);
    let transport = this.transports[kind].get(key);
    if (transport === undefined) {
      transport = this.createTextTransport({
        origin,
        tls: this.tls === null ? null : { ...this.tls, identity: origin.host.replace(/^\[|\]$/g, "") },
        maxSockets: MAX_SOCKETS[kind],
        headers: { accept: "application/json", authorization: this.authorization },
        lookup: this.lookup,
        reportsUnreachable: true,
        failures: couchbaseFailures(key),
      });
      this.transports[kind].set(key, transport);
    }
    return transport;
  }

  /**
   * Capella advertises its endpoint as an SRV record, so a host with no port is
   * looked up before use. A DNS failure is never fatal: the host is then used
   * as a plain A record, which is what every self-hosted cluster needs anyway.
   */
  private getHost(): Promise<string> {
    this.hostLookup ??= this.resolveHost();
    return this.hostLookup;
  }

  private async resolveHost(): Promise<string> {
    if (this.explicitPort !== undefined) return this.host;

    const records = await this.resolveSrv(`${SRV_PREFIX}${this.host}`).catch(() => [] as SrvRecord[]);
    return records.length > 0 ? records[0].name : this.host;
  }

  /**
   * The connection carries one port, so the query origin is discovered rather than configured (decision 3), on the
   * first request that needs it and under that request's signal and byte bound. Cached for the transport's lifetime
   * and shared by concurrent requests, editor and agent alike - but a FAILED discovery is not kept, or one unreachable
   * moment, or one cancelled request, would poison every later query on the same connection.
   */
  private getQueryOrigin(signal: AbortSignal, maxResponseBytes: number): Promise<HttpOrigin> {
    this.queryOriginLookup ??= this.discoverQueryOrigin(signal, maxResponseBytes).catch((error: unknown) => {
      this.queryOriginLookup = null;
      throw error;
    });
    return this.queryOriginLookup;
  }

  private async discoverQueryOrigin(signal: AbortSignal, maxResponseBytes: number): Promise<HttpOrigin> {
    const host = await this.getHost();
    const payload = (await this.read(NODE_SERVICES_PATH, signal, maxResponseBytes)) as NodeServicesPayload | null;
    return this.pickQueryOrigin(payload ?? {}, host);
  }

  private pickQueryOrigin(payload: NodeServicesPayload, host: string): HttpOrigin {
    const nodes = Array.isArray(payload.nodesExt) ? payload.nodesExt : [];
    const serviceKey = this.tls ? "n1qlSSL" : "n1ql";

    for (const node of nodes) {
      // A NAT/Docker/Capella deployment advertises the reachable address here,
      // so it wins over the node's internal hostname when it carries the port.
      const external = node.alternateAddresses?.external;
      const externalPort = external?.ports?.[serviceKey];
      if (typeof externalPort === "number") {
        return httpOrigin(this.scheme, external?.hostname ?? node.hostname ?? host, externalPort, refusal);
      }

      const port = node.services?.[serviceKey];
      if (typeof port === "number") return httpOrigin(this.scheme, node.hostname ?? host, port, refusal);
    }

    return httpOrigin(this.scheme, host, this.tls ? DEFAULT_QUERY_TLS_PORT : DEFAULT_QUERY_PORT, refusal);
  }
}

/**
 * The transport the package's record opens each session over: a `CouchbaseHttpTransport` to `endpoint`, every socket
 * dialled through the lookup `lookup` answers, with the real SRV resolver and the SDK's own text transport.
 */
export const openHttpTransport: OpenCouchbaseTransport = (endpoint, lookup) =>
  new CouchbaseHttpTransport(endpoint, lookup);
