/**
 * Druid HTTP transport (issue #265, design spec sections 2, 3, 5, 6, 11 and 13)
 *
 * The only implementation of the DruidTransport seam, and the only file in the
 * provider allowed to know how Druid's SQL endpoint encodes a request and a
 * result: its `resultFormat`, its three header flags, the header ROWS it prepends,
 * its query context, its two error envelopes and its parameter type names.
 * `seam-guard.test.ts` fails the build the moment any of that vocabulary appears
 * elsewhere in the package's src/, which is what keeps "an Avatica JDBC client is
 * one new file" true rather than aspirational.
 *
 * Zero runtime dependency: the statement is one JSON POST, sent through the SDK's
 * text transport (`@libredb/provider-sdk/net`), the request Studio's own HTTP
 * providers dial with: one Agent per session, every socket resolved through the
 * lookup the open's egress service answers, no redirect followed, no proxy
 * variable read, the answer counted as it streams and refused past its bound, and
 * the TLS verification stated rather than defaulted.
 *
 * Four live-verified shapes drive nearly every decision below, and each is the
 * opposite of what a JSON API teaches (all on Apache Druid 37.0.0):
 *
 * - `resultFormat: "object"` LOSES data - `SELECT 1 AS c, 2 AS c` keeps only the
 *   last `c` - so the wire form is the positional `array` one, and the rows are
 *   rebuilt here from the declared names (spec section 2).
 * - A 64-bit integer arrives as an UNQUOTED JSON number, and there is no
 *   server-side setting to quote it, so the raw body is rewritten before it is
 *   parsed (spec section 3, `quoteUnsafeIntegers`).
 * - The error body's `error` field is a DISCRIMINATOR whose value is the literal
 *   string "druidException"; the message lives in `errorMessage`, and the HTTP
 *   status misclassifies - `SELECT 1/0` is a 500 for a user's typo (spec 5).
 * - Druid can fail AFTER committing a 200: a cancelled streamed query simply
 *   stops mid-value. It signals that by withholding a response TRAILER, which
 *   the request does not read, so a truncated body is the only evidence there is.
 */

import { BATCH_MAX_BYTES, PAGE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import {
  createTextTransport,
  describeFetchFailure,
  endpointUrl,
  type HttpOrigin,
  httpOrigin,
  jsonListReader,
  type LookupSource,
  networkFailureKind,
  neverSent,
  type TextAnswerInParts,
  type TextResponseWithHeaders,
  type TextTransportWithParts,
  type TransportFailureDetail,
  type TransportFailureKind,
  type TransportFailures,
} from "@libredb/provider-sdk/net";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
// The package's plan renderer (./plan.ts) parses the EXPLAIN plan columns with the same pass: those
// arrive as JSON *text* inside this body, so the pass below correctly leaves their digits alone and the inner parse is
// a second chance to round the same value.
import { quoteUnsafeIntegers } from "@libredb/provider-sdk/values";
import { DruidConfigError } from "./errors";
import {
  type DruidAgentQueryOptions,
  type DruidAnswer,
  DruidAnswerTooLargeError,
  type DruidCancelOutcome,
  type DruidColumns,
  DruidDeadlineError,
  DruidParameterError,
  type DruidEndpoint,
  DRUID_ERROR_CATEGORIES,
  DRUID_TRANSPORT_FAILURE,
  type DruidQueryOptions,
  type DruidQueryResult,
  type DruidRow,
  type DruidStatementOptions,
  type DruidTransport,
  DruidTransportError,
  type OpenDruidTransport,
} from "./transport";

// ============================================================================
// Constants
// ============================================================================

/** Spec section 11: the Broker serves this same path, and so does the Router. */
const SQL_PATH = "/druid/v2/sql";

/**
 * The engine every agent statement runs on, written into its request context and never taken from the caller. The
 * native engine refuses every write on this endpoint (`agent-boundary.ts`), and a request that named `msq-task` or
 * `msq-dart` would select another (tests/fixtures/druid/37.0.0/agent-boundary/ capture 01).
 */
const AGENT_ENGINE = "native";

/**
 * The status druid-basic-security answers a statement that names a datasource the user may not read, with no error
 * envelope, only `{"Access-Check-Result":"Unauthorized"}` (capture 06).
 */
const FORBIDDEN_STATUS = 403;
const ACCESS_CHECK_FIELD = "Access-Check-Result";

/** The answers to a cancel (capture 03): the statement was told to stop, or no statement holds the id. */
const CANCEL_ACCEPTED = 202;
const CANCEL_NOT_FOUND = 404;

/**
 * The most bytes a cancel's answer may carry: Druid answers it with no body (capture 03), or an error envelope, so
 * 64 KiB holds any answer it gives and refuses anything else unread.
 */
const CANCEL_MAX_BYTES = 64 * 1024;

const MIB = 1024 * 1024;

/** The most an answer that is read whole may take on the wire: the tree, a panel, a check. Parsed it takes several times that. */
const WHOLE_ANSWER_MAX_MIB = 32;

/**
 * What an answer may hold beside its rows: the description of its columns, or an error in the place of the rows. The
 * names and the two types of a column take some 50 bytes, and a table of tens of thousands of columns has room here.
 */
const ENVELOPE_MAX_MIB = 8;

/**
 * How long rows wait on their connection before an answer that then ends early is told as one nobody read: longer than a
 * host that shows a page takes, and shorter than the idle limits of the servers and proxies on the way.
 */
const LONG_WAIT_MS = 30_000;

/** How long the end of a statement that was given up on may take: whoever gave it up waits for that. */
const ABANDON_TIMEOUT_MS = 5_000;

/** How long until the end of a statement the server does not know yet is asked for again. */
const ABANDON_AGAIN_MS = 100;

/**
 * The most requests one session has in flight at once, each on a socket of its own; a further request waits for one.
 *
 * One bound for each kind of request, so that none stands behind another kind. An editor's answer holds its socket while
 * its rows wait to be read, which can be minutes, so its bound is the one of the statements whose rows wait, and each of
 * those holds one of the Broker's HTTP threads too (`druid.server.http.numThreads`, 40 or more by default). The reads of
 * the tree, the panels and the agent are answered at once, and the overview panel sends several.
 */
const MAX_SOCKETS = Object.freeze({ whole: 8, unread: 16, cancel: 4 });

/**
 * The header the endpoint is sent a credential in. Live-verified (spec section 1): a default install loads no security
 * extension and IGNORES it entirely - a bogus Basic header still answers 200 - so credentials are optional, and sending
 * none is the normal case. When they are configured they are for the `druid-basic-security` extension.
 */
const AUTHORIZATION_HEADER = "authorization";

/**
 * Spec section 2, a correctness decision rather than a preference. Live-verified:
 * `SELECT 1 AS c, 2 AS c` with `resultFormat: "object"` answers
 * `[{"c":{...}},{"c":2}]` - the object form silently drops every duplicate column
 * but the last, and duplicate output names are legal SQL that real joins produce.
 * The array form is positional, so it keeps both, and column order becomes
 * authoritative.
 */
const RESULT_FORMAT = "array";

/**
 * Asked for on every statement. Without them the positional rows carry no names
 * and no types at all, so there would be nothing to rebuild a row object from.
 */
const HEADER_FLAGS = Object.freeze({ header: true, typesHeader: true, sqlTypesHeader: true });

/**
 * Exactly three rows precede the data when all three flags above are set - one
 * per flag, in this order. Live-verified, including for a result set with NO rows
 * (`WHERE id = -1` still answers `[["id"],["LONG"],["BIGINT"]]`), which is why a
 * shorter payload cannot be data.
 */
const NAME_ROW = 0;
const NATIVE_TYPE_ROW = 1;
const SQL_TYPE_ROW = 2;
const HEADER_ROW_COUNT = 3;

/**
 * The fields the two envelopes carry (spec section 5), read back from the live
 * cluster. Frozen and named so no call site spells one twice, and so the seam
 * guard can prove that only this file reads them.
 */
const ERROR_FIELDS = Object.freeze({
  /**
   * A DISCRIMINATOR in the modern shape, a real message in the legacy one - which
   * is why it is only ever the fallback, and never when it holds the token below.
   */
  DISCRIMINATOR: "error",
  MESSAGE: "errorMessage",
  /** The classifier: present in BOTH shapes, and a closed enum. */
  CATEGORY: "category",
  CODE: "errorCode",
  /** Druid's guess at who should read the message. Carried for display only. */
  PERSONA: "persona",
  /**
   * Legacy-shape-only and deliberately NOT surfaced: the Java exception class and
   * the data server's address. Recorded here because this file is the record of
   * what the wire contains, but a `org.apache.druid.query.QueryTimeoutException`
   * and a container IP tell the person who wrote the statement nothing.
   */
  CLASS: "errorClass",
  HOST: "host",
} as const);

/**
 * The value `error` holds in the modern envelope. Spec section 5, point 1: it is a
 * discriminator, so falling back to it would print "druidException" to the person
 * who mistyped a datasource name.
 */
const ERROR_DISCRIMINATOR = "druidException";

/** The Druid SQL type names a positional parameter may declare (spec section 13). */
const PARAMETER_TYPES = Object.freeze({
  VARCHAR: "VARCHAR",
  BIGINT: "BIGINT",
  DOUBLE: "DOUBLE",
  BOOLEAN: "BOOLEAN",
  TIMESTAMP: "TIMESTAMP",
} as const);

const UNREADABLE_PAYLOAD = "Druid ended the response before it was complete, so the result is incomplete";
/** A read of a result its caller had let go of. */
const LET_GO = "The result was closed, so no more of it is read";
/** The same words as those of the SDK's request, which a statement that waits for its answer fails with. */
const CLOSED = "The connection was closed, so the request did not complete";
const NOT_AN_ARRAY = "Druid answered a SQL result that is not the array it was asked for";

/**
 * Where the cluster reports how much of the queried data it could actually reach
 * (issue #273), and the one field of it this transport reads.
 *
 * Recorded live on 37.0.0 while #265 was built: every successful answer carries
 * this header, and its segment list is EMPTY for a complete result. A non-empty
 * list means the rows are a partial answer while the status is still 200 - the one
 * condition a client cannot infer from the body, since a short row set looks
 * exactly like a correct one.
 *
 * The request answers the response headers it is built to name, in lower case,
 * and no other; a value past the SDK's 8192-byte bound for one header refuses the
 * answer unread (`DruidAnswerTooLargeError`). Druid bounds the header well below
 * that by default.
 */
const RESPONSE_CONTEXT_HEADER = "x-druid-response-context";
const MISSING_SEGMENTS_FIELD = "missingSegments";

// ============================================================================
// Wire shapes
// ============================================================================

/** One positional parameter as the endpoint takes it. */
interface DruidParameter {
  type: string;
  /** `unknown` because a bigint reaches the body as a raw JSON literal. */
  value: unknown;
}

/** One HTTP response, already read so the body can be inspected twice. */
interface HttpOutcome {
  ok: boolean;
  status: number;
  text: string;
  /** As `unavailableSegments` on the neutral result: null when the answer said nothing. */
  unavailableSegments: number | null;
}

/**
 * Serialize the parameters array by hand, so a bigint reaches Druid as a bare
 * literal.
 *
 * `JSON.stringify` cannot help: it throws outright on a bigint, and it has no way to
 * emit an unquoted literal wider than a double. `JSON.rawJSON` can, but it is the
 * ES2025 JSON source-text proposal - V8 12.4 / Node 22.2 - and when this was written
 * the package declared `engines.node: ">=20.9.0"`, so depending on it would have thrown
 * a bare TypeError on a runtime the package claimed to support. The floor is now
 * ">=24.0.0" (#326) and `JSON.rawJSON` is available; replacing this is tracked as
 * backlog A6 rather than folded into a runtime-baseline change.
 *
 * Building the array as text is what remains, and it is deliberately STRUCTURAL rather
 * than a marker-and-substitute pass. An earlier version wrapped the digits in a
 * sentinel and unquoted it with a regex over the finished body; that is unsound,
 * because the sentinel is only as private as the values flowing through it - a caller
 * whose VARCHAR parameter happened to contain the sentinel would have had that string
 * silently unquoted into a number. Emitting the literal in the first place cannot
 * collide with anything, because no marker ever exists.
 *
 * Everything that is not a bigint still goes through `JSON.stringify`, so the escaping
 * of user strings is the runtime's, not ours.
 */
function serializeParameters(parameters: readonly DruidParameter[]): string {
  const encoded = parameters.map((parameter) =>
    typeof parameter.value === "bigint"
      ? `{"type":${JSON.stringify(parameter.type)},"value":${parameter.value.toString()}}`
      : JSON.stringify(parameter),
  );

  return `[${encoded.join(",")}]`;
}

// ============================================================================
// Pure helpers
// ============================================================================

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** A field the envelope reported as usable text, or null when it reported none. */
function textField(envelope: Record<string, unknown>, field: string): string | null {
  const value = envelope[field];
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * How many segments the answer says the cluster could not reach, or null when it
 * said nothing readable about that.
 *
 * Only the LENGTH of the list is read, never an entry - the descriptors name
 * intervals, versions and partition numbers of segments this client has no other
 * business knowing, and a Druid that respells one must not change what a partial
 * answer reports.
 *
 * Anything unreadable - no header, a proxy's own text, a context without the list
 * - answers null rather than zero. A zero here would state that the cluster
 * confirmed a complete result, which is precisely the claim the source did not
 * make.
 */
function unavailableSegmentCount(header: string | null): number | null {
  const context = asRecord(parseJson(header ?? ""));
  const missing = context?.[MISSING_SEGMENTS_FIELD];

  return Array.isArray(missing) ? missing.length : null;
}

// ============================================================================
// The result (spec section 2)
// ============================================================================

/**
 * One type per column, keyed by the unique name.
 *
 * A column the header row did not reach is left OUT rather than given a
 * placeholder: an invented type name would be indistinguishable from one the
 * server sent.
 */
function typesByName(fieldNames: readonly string[], row: unknown): Record<string, string> {
  const declared = Array.isArray(row) ? (row as unknown[]) : [];

  return Object.fromEntries(
    fieldNames.flatMap((name, column) => (column < declared.length ? [[name, String(declared[column])]] : [])),
  );
}

/**
 * The columns that the header rows describe, given the first row of all, `names`.
 *
 * `SELECT 1 AS c, 2 AS c` really declares `["c","c"]` (live-verified), and a row is a record to some of its readers, so
 * the repeat is numbered as the names are read or the second column disappears BEFORE the seam rather than after it.
 */
function columnsOf(names: readonly unknown[], header: readonly unknown[]): DruidColumns {
  const fieldNames = uniqueFieldNames(names.map(String));
  return {
    fieldNames,
    sqlTypes: typesByName(fieldNames, header[SQL_TYPE_ROW]),
    nativeTypes: typesByName(fieldNames, header[NATIVE_TYPE_ROW]),
  };
}

/**
 * One positional row, which has a value for each column.
 *
 * A row whose value count differs from the header cannot be read by position:
 * padding it would invent nulls and cutting it would drop values, both silently.
 * Only a truncated body or a rewrite produces one, so it fails like a short header.
 */
function checkedRow(fieldNames: readonly string[], row: unknown): readonly unknown[] {
  if (!Array.isArray(row) || row.length !== fieldNames.length) {
    const count = Array.isArray(row) ? row.length : 0;
    throw new DruidTransportError(
      `Druid answered a row with ${count} values for ${fieldNames.length} columns, so the result cannot be read`,
    );
  }
  return row as unknown[];
}

/** One positional row, rebuilt as the record the seam promises. */
function toRow(fieldNames: readonly string[], row: readonly unknown[]): DruidRow {
  return Object.fromEntries(fieldNames.map((name, column) => [name, row[column]]));
}

function toQueryResult(
  payload: unknown[],
  executionTimeMs: number,
  unavailableSegments: number | null,
): DruidQueryResult {
  const names = payload[NAME_ROW];
  // A payload shorter than the header, or one whose first row is not the name array,
  // CANNOT be a healthy answer to the request this transport sends - and it must not
  // be reported as an empty one.
  //
  // Live-verified: with all three header flags set, even a result set with no rows
  // answers exactly `[["id"],["LONG"],["BIGINT"]]`, and a bare `SET` (the only other
  // statement form Druid's grammar accepts) is rejected outright rather than answering
  // short. So there is no legitimate way to receive fewer than three rows.
  //
  // What can produce one is a truncated body, or a proxy that rewrote the response.
  // Returning `{ rows: [] }` there would render the most convincing possible lie: a
  // successful query over the right datasource that happens to have found nothing.
  // Data loss has to surface as a failure, which is the same reason the streamed
  // mid-response case above raises rather than returns.
  if (payload.length < HEADER_ROW_COUNT || !Array.isArray(names)) {
    throw new DruidIncompleteAnswerError();
  }

  const columns = columnsOf(names, payload);
  const { fieldNames } = columns;
  return {
    rows: payload.slice(HEADER_ROW_COUNT).map((row) => toRow(fieldNames, checkedRow(fieldNames, row))),
    ...columns,
    executionTimeMs,
    unavailableSegments,
  };
}

// ============================================================================
// Failures (spec section 5)
// ============================================================================

/**
 * The failure an envelope describes, or `fallback` when it described none.
 *
 * Nothing here reads the HTTP status except to name it in that fallback. Spec
 * section 5, point 3, live-verified: `SELECT 1/0` answers HTTP 500 with
 * `persona: "ADMIN"` and `category: "UNCATEGORIZED"` for what is an ordinary user
 * mistake, so classifying on the status would tell the user the cluster is broken
 * when they divided by zero. `category` is the classifier because it is present in
 * BOTH envelopes and is a closed enum; the stand-in below means "nothing
 * classified this", which is not the same as Druid's own `UNCATEGORIZED`.
 */
function envelopeError(payload: unknown, fallback: string): DruidTransportError {
  const envelope = asRecord(payload) ?? {};
  const discriminated = textField(envelope, ERROR_FIELDS.DISCRIMINATOR);

  return new DruidTransportError(
    textField(envelope, ERROR_FIELDS.MESSAGE) ??
      (discriminated === ERROR_DISCRIMINATOR ? null : discriminated) ??
      fallback,
    textField(envelope, ERROR_FIELDS.CATEGORY) ?? DRUID_TRANSPORT_FAILURE,
    textField(envelope, ERROR_FIELDS.CODE) ?? DRUID_TRANSPORT_FAILURE,
    textField(envelope, ERROR_FIELDS.PERSONA),
  );
}

/** An answer that ended before it was complete. The wait of its rows may be why (`LONG_WAIT_MS`). */
class DruidIncompleteAnswerError extends DruidTransportError {
  constructor() {
    super(UNREADABLE_PAYLOAD);
    // Its parent's constructor makes every one of its own a plain `DruidTransportError`.
    Object.setPrototypeOf(this, DruidIncompleteAnswerError.prototype);
  }
}

/** The failure of an answer that ended early after its rows had waited `waitedMs` to be read. */
function gaveUpWaitingFailure(waitedMs: number): DruidTransportError {
  return new DruidTransportError(
    `Druid ended the response in the middle of the result, whose rows had waited ${Math.round(waitedMs / 1000)} seconds to be read: the statement's time limit counts that wait, and a server or a proxy on the way may close an answer that nobody reads. Run the statement again, and read its rows without a long pause.`,
  );
}

/** The refusal of a row past `PAGE_MAX_BYTES`: Studio shows no page that holds more, so no part of it is read further. */
function rowTooLargeFailure(): DruidAnswerTooLargeError {
  return new DruidAnswerTooLargeError(
    `One row of the result is larger than ${PAGE_MAX_BYTES / MIB} MiB and cannot be read here, so the result was not read further. Select fewer columns, or a part of the largest value, for example with SUBSTRING().`,
  );
}

/** The refusal of an answer read whole past `WHOLE_ANSWER_MAX_MIB`. */
function wholeAnswerTooLargeFailure(): DruidAnswerTooLargeError {
  return new DruidAnswerTooLargeError(
    `Druid answered one of Studio's own reads with more than ${WHOLE_ANSWER_MAX_MIB} MiB, so it was not read to its end. Ask for less at once, such as one datasource in the place of all of them, or read the system table with a statement of your own.`,
  );
}

/** The refusal of an answer that holds more than `ENVELOPE_MAX_MIB` beside its rows. */
function envelopeTooLargeFailure(): DruidAnswerTooLargeError {
  return new DruidAnswerTooLargeError(
    `Druid sent more than ${ENVELOPE_MAX_MIB} MiB beside the rows of the result, so it was not read. Select fewer columns.`,
  );
}

/** The prefix of every failure of a request that got no answer, as the legacy provider worded it. */
function failed(message: string): string {
  return `Druid request failed: ${message}`;
}

/** Node's code, which Bun's TLS layer raises too, for a certificate that does not name the host it was checked against. */
const CERTIFICATE_NAME_MISMATCH = "ERR_TLS_CERT_ALTNAME_INVALID";

function ownCode(value: unknown): unknown {
  return typeof value === "object" && value !== null ? (value as { code?: unknown }).code : undefined;
}

/** Whether what the runtime raised, or the error it wraps, is a certificate that does not name the host checked. */
function isCertificateNameMismatch(cause: unknown): boolean {
  const wrapped = typeof cause === "object" && cause !== null ? (cause as { cause?: unknown }).cause : undefined;
  return ownCode(cause) === CERTIFICATE_NAME_MISMATCH || ownCode(wrapped) === CERTIFICATE_NAME_MISMATCH;
}

/**
 * The refusal of a certificate that does not name the SSH tunnel's far end, worded as the legacy provider worded it
 * (its `TunnelCertificateNameError`): the socket dialled the tunnel's local forward, which is gone once the call ends,
 * so a sentence naming the address dialled would point at the wrong host. This one names the host the certificate was
 * checked against, and only it, since the runtime's own reason lists the names the certificate carries, which come
 * from the server.
 */
function tunnelCertificateSentence(farEnd: string): string {
  return `the server's certificate does not name ${farEnd}, the host the SSH tunnel forwards to (${CERTIFICATE_NAME_MISMATCH})`;
}

/**
 * The SDK request's failures, built as the seam's own errors (the SDK's `TransportFailures`), so every throw out of the
 * seam is a `DruidTransportError` but a refused configuration, each in the stand-in category since the cluster named
 * nothing:
 *
 * - a refused option or request is a `DruidConfigError`, raised before any socket;
 * - a deadline is a `DruidDeadlineError`, which Studio reads as a timeout;
 * - an answer, or the response-context header's value, past its bound is a `DruidAnswerTooLargeError`, refused unread;
 * - a refused redirect is the SDK's sentence alone, naming the status and the target's origin, as a connection failure;
 * - a deadline while the socket was still connecting names the address, as a connection that never opened;
 * - a body the server cut short after the answer began is the incomplete result it is (`UNREADABLE_PAYLOAD`), as a
 *   body cut mid-value reads, since Druid cancels a streamed statement by ending the body there;
 * - through an SSH tunnel, a certificate that does not name the far end (`tunnelFarEnd`) is worded by
 *   `tunnelCertificateSentence`, naming that far end, as a TLS failure;
 * - any other TLS or network failure is worded by `describeFetchFailure` over what the runtime raised, as the legacy
 *   provider's `fetch` failures were, and carries the runtime's failure kind where it named one; a cancel and a refused
 *   encoding carry the SDK's sentence and no kind.
 */
function druidFailures(originUrl: string, tunnelFarEnd: string | undefined): TransportFailures {
  return {
    refusal: (message) => new DruidConfigError(message),
    failure: (kind: TransportFailureKind, message: string, detail?: TransportFailureDetail) => {
      if (kind === "timeout") return new DruidDeadlineError(failed(message));
      if (kind === "too-large") return new DruidAnswerTooLargeError(failed(message));
      if (kind === "redirect") return new DruidTransportError(message, undefined, undefined, null, "redirect");
      if (kind === "network" && detail?.truncated === true) return new DruidIncompleteAnswerError();
      if (kind === "tls" && tunnelFarEnd !== undefined && isCertificateNameMismatch(detail?.cause)) {
        return new DruidTransportError(
          failed(tunnelCertificateSentence(tunnelFarEnd)),
          undefined,
          undefined,
          null,
          "tls",
        );
      }
      if ((kind === "tls" || kind === "network") && detail?.cause !== undefined) {
        const failure = kind === "tls" ? "tls" : networkFailureKind(detail.cause);
        return new DruidTransportError(
          failed(describeFetchFailure(detail.cause, originUrl)),
          undefined,
          undefined,
          null,
          failure,
        );
      }
      return new DruidTransportError(failed(message));
    },
    unreachable: (endpoint, waitedMs) =>
      new DruidTransportError(
        failed(`${endpoint} could not be reached within ${waitedMs}ms`),
        undefined,
        undefined,
        null,
        "timed-out",
      ),
  };
}

/** The `Authorization` header of a named user, or undefined for a connection that names none. */
function authorizationFor(user: string | undefined, password: string | undefined): string | undefined {
  if (!user) return undefined;
  return `Basic ${Buffer.from(`${user}:${password ?? ""}`, "utf8").toString("base64")}`;
}

/** The text of a body, or of some of its rows, parsed with every integer too wide for a double quoted first. */
const parseExactly = (text: string): unknown => JSON.parse(quoteUnsafeIntegers(text)) as unknown;

/**
 * The rows of a whole body, or the reason it could not be read as rows.
 *
 * The unparseable case is not defensive padding: live-reproduced on 37.0.0, a
 * large streamed result cancelled through `DELETE /druid/v2/sql/{sqlQueryId}`
 * answers HTTP **200**, streams 3.6 MB and then simply stops, its body cut
 * mid-value. Druid signals that by WITHHOLDING the `X-Druid-Response-Complete`
 * trailer it otherwise sends, and the request does not read an HTTP trailer,
 * so the truncated body is the only evidence a client has. Reporting a JSON parse
 * complaint would tell the person who ran the query nothing; reporting an empty
 * success would be worse.
 *
 * A failure the Broker learns of before it commits the status - `1/(id-1005)` after
 * 35 MB of rows had already crossed the cluster - still answers a clean 500 whose
 * body is the error envelope ALONE, with no partial result in front of it. One it
 * meets while it writes the rows (measured: a division by zero in row 900,001 of a
 * million) ends the body after the last whole row, without the list's end, and says
 * its reason in a trailer too, `X-Error-Message`.
 */
function parseRows(text: string): unknown[] {
  let payload: unknown;
  try {
    payload = parseExactly(text);
  } catch {
    throw new DruidIncompleteAnswerError();
  }

  // An object where an array was promised is either an error Druid committed after
  // the status or a proxy rewriting the body; reading it as an error beats
  // reporting no rows.
  if (!Array.isArray(payload)) throw envelopeError(payload, NOT_AN_ARRAY);
  return payload;
}

// ============================================================================
// Parameters (spec section 13)
// ============================================================================

/** The most specific name available for a value the mapping refuses. */
function typeName(value: unknown): string {
  if (typeof value !== "object" || value === null) return typeof value;
  return value.constructor?.name ?? "object";
}

function unmappable(detail: string): DruidParameterError {
  return new DruidParameterError(`Druid has no parameter type for ${detail}`);
}

/**
 * `Infinity` and `NaN` have no JSON form: `JSON.stringify` turns both into `null`,
 * which the server would read as a null comparison. Refusing beats sending a value
 * it will misread.
 *
 * An integral `number` outside the safe range is refused for a subtler reason: by the
 * time it arrives here it is ALREADY wrong. A caller writing `9007199254740993`
 * as a number literal handed us `9007199254740992` - JavaScript rounded it before the
 * transport existed - and there is nothing here that can recover the digit. Sending it
 * would filter on a value the user never wrote and return a plausible wrong row set,
 * so the refusal names the fix: pass a `bigint`, which this transport binds exactly.
 * The same check catches an integral double far past Druid's own BIGINT range.
 */
function numberParameter(value: number): DruidParameter {
  if (!Number.isFinite(value)) throw unmappable(`the non-finite number ${value}`);
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw unmappable(`the integer ${value}, which JavaScript has already rounded - pass a bigint instead`);
  }

  return Number.isInteger(value) ? { type: PARAMETER_TYPES.BIGINT, value } : { type: PARAMETER_TYPES.DOUBLE, value };
}

/** Live-verified: `{"type":"TIMESTAMP","value":0}` against `__time > ?` matches every row. */
function timestampParameter(value: Date): DruidParameter {
  const millis = value.getTime();
  if (Number.isNaN(millis)) throw unmappable("an invalid Date");

  return { type: PARAMETER_TYPES.TIMESTAMP, value: millis };
}

/**
 * A bigint reaches the body as a RAW, UNQUOTED literal, because the obvious
 * encoding is refused by the server. Live-verified on 37.0.0:
 *
 *     {"type":"BIGINT","value":"9007199254740993"}   -> RUNTIME_FAILURE, "Cannot handle query"
 *     {"type":"BIGINT","value":9007199254740993}     -> matches the row exactly
 *
 * Design spec section 13 says a bigint goes over "as a string value"; that is the
 * one line of the spec the live cluster contradicts, so the unquoted form is what
 * is implemented and this is the record of why.
 *
 * The bigint is carried through as a bigint and emitted as a literal by
 * `serializeParameters`, which is where the reason `JSON.stringify` and
 * `JSON.rawJSON` are both unusable is recorded.
 */
function bigintParameter(value: bigint): DruidParameter {
  return { type: PARAMETER_TYPES.BIGINT, value };
}

function toParameter(value: unknown): DruidParameter {
  if (typeof value === "string") return { type: PARAMETER_TYPES.VARCHAR, value };
  if (typeof value === "boolean") return { type: PARAMETER_TYPES.BOOLEAN, value };
  if (typeof value === "number") return numberParameter(value);
  if (typeof value === "bigint") return bigintParameter(value);
  if (value instanceof Date) return timestampParameter(value);
  // Live-verified: a VARCHAR parameter with a null value executes and matches the
  // rows a null comparison should, which is the honest encoding for "no value".
  if (value === null || value === undefined) return { type: PARAMETER_TYPES.VARCHAR, value: null };

  throw unmappable(`a value of type ${typeName(value)}`);
}

/**
 * An agent statement's failure. A 403 whose body carries no category is the authorizer's refusal of what the statement
 * names, which it answers outside the error envelope, so it leaves as FORBIDDEN with the authorizer's own words: the
 * statement's to repair, never a failed sign-in.
 */
function agentFailure(outcome: HttpOutcome): DruidTransportError {
  const payload = parseJson(outcome.text);
  const failure = envelopeError(payload, `Druid request failed with HTTP ${outcome.status}`);
  if (outcome.status !== FORBIDDEN_STATUS || failure.isServerAnswer()) return failure;
  const accessCheck = textField(asRecord(payload) ?? {}, ACCESS_CHECK_FIELD);
  return new DruidTransportError(
    `Druid refused the statement with HTTP ${FORBIDDEN_STATUS}${accessCheck === null ? "" : `: ${accessCheck}`}`,
    DRUID_ERROR_CATEGORIES.FORBIDDEN,
    DRUID_ERROR_CATEGORIES.FORBIDDEN,
  );
}

// ============================================================================
// An answer read as it is asked for
// ============================================================================

/** The headers and the body of an answer, the body read as it is asked for. */
type BodyInParts = TextAnswerInParts<TextResponseWithHeaders<typeof RESPONSE_CONTEXT_HEADER>>;

/** How the connection of a request failed by itself, or undefined where `error` is another failure. */
const connectionFailure = (error: unknown) => (error instanceof DruidTransportError ? error.failure : undefined);

/**
 * Whether the connection of a request failed by itself in a way in which an open one can: it was reset, or its other end
 * fell silent, which has the kind of one that never opened in time. The server may still compute the statement then.
 */
const failedOpen = (error: unknown): boolean => ["reset", "timed-out"].includes(connectionFailure(error) ?? "");

/**
 * Whether the server has no statement to end after `error`: the request was stopped before it was sent, or its connection
 * never opened.
 */
const neverReached = (error: unknown): boolean =>
  neverSent(error) || (connectionFailure(error) !== undefined && !failedOpen(error));

const isSuccess = (status: number): boolean => status >= 200 && status < 300;

/** What an answer asks of the session it runs on. */
export interface AnswerCalls {
  /** Sends the statement, and answers once the headers of its answer came. `signal` ends it, also after that. */
  readonly send: (signal: AbortSignal) => Promise<BodyInParts>;
  /**
   * Ends the statement on the server, as far as the server lets it. It never rejects. `sentAt` is when the statement was
   * handed over to be sent, by `performance.now()`, and null where the server knows it or has lost it.
   */
  readonly abandon: (sentAt: number | null) => Promise<void>;
  /** The statement is over: it ended, or its end was asked for and answered. */
  readonly over: () => void;
}

/**
 * One statement and its answer, sent with the first read and read a part of the body at a time.
 *
 * The body is one JSON list, whose first three elements describe the columns and whose others are the rows, so a row is
 * read once it ended and nothing but the row that has not ended is held. An answer that `isWhole` has a bound for all of
 * it, and one read as it is asked for a bound for each row; the bounds hold to the byte, wherever the parts end.
 */
export class StatementAnswer implements DruidAnswer {
  ended = false;
  columns: DruidColumns | null = null;
  unavailableSegments: number | null = null;
  rowCount = 0;
  rowBytes = 0;
  nextRowBytes: number | undefined;

  private readonly reader = jsonListReader(null, parseExactly);
  private readonly stopping = new AbortController();
  private sending: Promise<BodyInParts> | undefined;
  private body: BodyInParts | undefined;
  /** The bytes of the body so far, and those of its elements when the last one that is no row had not ended. */
  private bytes = 0;
  private headerBytes = 0;
  private header: unknown[] = [];
  /** The body until its list opened: all of it where it is no list. */
  private before: Buffer[] | undefined = [];
  /** Whether the unfinished row was said to be a large one. */
  private isAnnounced = false;
  /** When the last read answered, and the longest the rest waited after one. */
  private readAt = 0;
  private waitedMs = 0;
  /** When the statement was handed over to be sent, as long as the server may not know it. */
  private sentAt: number | null = null;
  /** Whether the server has nothing more to say, or was never asked, so that there is no statement to end. */
  private answered = false;
  /** Why nothing more is read, once the answer failed or was let go of. Every read after that fails with it. */
  private failure: { readonly reason: unknown } | undefined;
  private abandoned: Promise<void> | undefined;

  constructor(
    private readonly calls: AnswerCalls,
    private readonly isWhole: boolean,
  ) {}

  async read(): Promise<readonly (readonly unknown[])[]> {
    if (this.failure !== undefined) throw this.failure.reason;
    if (this.ended) return [];
    this.nextRowBytes = undefined;
    try {
      return await this.step();
    } catch (error) {
      throw await this.letGo(error);
    }
  }

  get textPlaces(): ReadonlySet<number> {
    return this.reader.textPlaces;
  }

  /** `why` is what every later read fails with. */
  async stop(why = LET_GO): Promise<void> {
    if (!this.ended) await this.letGo(new DruidTransportError(failed(why)));
  }

  /**
   * Lets go of the body, or of the request where that has not come, and ends the statement. The connection goes first:
   * a server that is writing rows ends with it at once, and one that still computes them only where it is told to.
   * Answers the first `reason`, whatever the connection says now that it was closed.
   */
  private async letGo(reason: unknown): Promise<unknown> {
    const { reason: first } = (this.failure ??= { reason });
    this.body?.close();
    this.stopping.abort();
    // A request that was under way fails by that, and `begun` notes what it leaves on the server.
    await this.sending?.catch(() => {});
    // Once, which every call waits for.
    if (!this.answered) await (this.abandoned ??= this.calls.abandon(this.sentAt));
    this.calls.over();
    return first;
  }

  /** Reads on by one part of the body: the rows that ended in it. */
  private async step(): Promise<readonly (readonly unknown[])[]> {
    this.body ??= await (this.sending ??= this.begun());
    this.waitedMs = Math.max(this.waitedMs, performance.now() - this.readAt);
    try {
      const part = await this.body.read();
      this.readAt = performance.now();
      if (part !== null) return this.take(part);
      this.answered = true;
      this.finish();
      return [];
    } catch (error) {
      const isWait = error instanceof DruidIncompleteAnswerError && this.waitedMs >= LONG_WAIT_MS;
      throw isWait ? gaveUpWaitingFailure(this.waitedMs) : error;
    }
  }

  /** Sends the statement, and answers its body once the server took it. */
  private async begun(): Promise<BodyInParts> {
    let body: BodyInParts;
    this.sentAt = performance.now();
    try {
      body = await this.calls.send(this.stopping.signal);
      this.sentAt = null;
    } catch (error) {
      this.answered = neverReached(error);
      if (failedOpen(error)) this.sentAt = null;
      throw error;
    }
    if (!isSuccess(body.status)) {
      const text = await body.rest(ENVELOPE_MAX_MIB * MIB);
      const failure = envelopeError(parseJson(text), `Druid request failed with HTTP ${body.status}`);
      // Only Druid's own words say that the statement is over: behind a gateway that gave up waiting it still runs.
      this.answered = failure.isServerAnswer();
      throw failure;
    }
    this.unavailableSegments = unavailableSegmentCount(body.headers[RESPONSE_CONTEXT_HEADER]);
    this.readAt = performance.now();
    return body;
  }

  /** The rows that ended in `part`, which is read up to each bound and then past it, so that none is off by a part. */
  private take(part: Buffer): (readonly unknown[])[] {
    const rows: (readonly unknown[])[] = [];
    for (let at = 0; at < part.length;) {
      const end = at + this.room();
      for (const row of this.takePiece(part.subarray(at, end))) rows.push(row);
      at = end;
    }
    this.rowCount += rows.length;
    if (rows.length > 0) this.isAnnounced = false;
    // Nothing is said of a row that ended in the part that took it past that size: it is in memory already.
    if (!this.isWhole && !this.isAnnounced && this.columns !== null && this.reader.unfinished >= BATCH_MAX_BYTES) {
      this.isAnnounced = true;
      this.nextRowBytes = PAGE_MAX_BYTES;
    }
    return rows;
  }

  /** How many bytes may come until one is past the bound of the element that comes. */
  private room(): number {
    if (this.columns === null) return ENVELOPE_MAX_MIB * MIB + 1 - this.bytes;
    return PAGE_MAX_BYTES + 1 - this.reader.unfinished;
  }

  private takePiece(piece: Buffer): (readonly unknown[])[] {
    const { reader } = this;
    const elementBytes = this.bytes - reader.rest;
    this.bytes += piece.length;
    this.before?.push(piece);
    let elements: unknown[];
    try {
      elements = reader.take(piece);
    } catch (error) {
      throw error instanceof SyntaxError ? new DruidIncompleteAnswerError() : error;
    }
    if (reader.head() !== null) this.before = undefined;

    if (this.columns === null) {
      const missing = HEADER_ROW_COUNT - this.header.length;
      this.header.push(...elements.slice(0, missing));
      elements = elements.slice(missing);
      const names = this.header[NAME_ROW];
      if (this.header.length > 0 && !Array.isArray(names)) throw new DruidIncompleteAnswerError();
      if (this.header.length === HEADER_ROW_COUNT) {
        this.columns = columnsOf(names as unknown[], this.header);
        this.header = [];
        this.headerBytes = elementBytes;
      }
    }
    this.checkHeld();
    const { columns } = this;
    if (columns === null) return [];
    this.rowBytes = this.bytes - reader.rest - reader.unfinished - this.headerBytes;
    return elements.map((row) => checkedRow(columns.fieldNames, row));
  }

  /** Refuses an answer that takes more than the package holds of it. */
  private checkHeld(): void {
    const { rest, unfinished } = this.reader;
    const beside = this.columns === null ? this.bytes : rest;
    if (beside > ENVELOPE_MAX_MIB * MIB) throw envelopeTooLargeFailure();
    if (this.isWhole && this.bytes - rest > WHOLE_ANSWER_MAX_MIB * MIB) throw wholeAnswerTooLargeFailure();
    if (unfinished > PAGE_MAX_BYTES) throw rowTooLargeFailure();
  }

  /** The body ended: with the list, or with the reason why there is none, or before either was whole. */
  private finish(): void {
    // A body that is no list is an error in its place, or was cut.
    if (this.before !== undefined) parseRows(Buffer.concat(this.before).toString("utf8"));
    if (this.reader.end() === null || this.columns === null) throw new DruidIncompleteAnswerError();
    this.ended = true;
    this.calls.over();
  }
}

// ============================================================================
// Transport
// ============================================================================

class DruidHttpTransport implements DruidTransport {
  public readonly kind = "http" as const;

  private readonly origin: HttpOrigin;
  private readonly endpoint: string;
  /**
   * The session's requests, by what becomes of the answer: read whole at once, read as an editor's rows are asked for,
   * or a cancel's. Each kind has its own Agent and bound (`MAX_SOCKETS`).
   */
  private readonly http: Readonly<
    Record<keyof typeof MAX_SOCKETS, TextTransportWithParts<TextResponseWithHeaders<typeof RESPONSE_CONTEXT_HEADER>>>
  >;
  /** The answers of the statements that only read and are not over, which the close ends on the server. */
  private readonly reading = new Set<StatementAnswer>();

  /**
   * Builds the session's request: the origin validated, and on HTTPS the server's certificate verified against the
   * runtime's trust store and checked against `endpoint.identity`, the connection's host or the SSH tunnel's far end,
   * never the local forward the socket dials. That is what the legacy provider's `fetch` did on every TLS mode but
   * `disable`, so the package is never weaker. The constructor opens nothing; the lookup source is asked once, here.
   */
  constructor(endpoint: DruidEndpoint, lookup: LookupSource) {
    const refusal = (message: string) => new DruidConfigError(message);
    this.origin = httpOrigin(endpoint.secure ? "https" : "http", endpoint.host, endpoint.port, refusal);
    this.endpoint = endpointUrl(this.origin, SQL_PATH, refusal);
    const authorization = authorizationFor(endpoint.user, endpoint.password);
    const answered = lookup(this.origin.host);
    const transport = (maxSockets: number) =>
      createTextTransport({
        origin: this.origin,
        tls: endpoint.secure ? { rejectUnauthorized: true, identity: endpoint.identity } : null,
        maxSockets,
        headers: authorization === undefined ? {} : { [AUTHORIZATION_HEADER]: authorization },
        lookup: () => answered,
        reportsUnreachable: true,
        responseHeaderNames: [RESPONSE_CONTEXT_HEADER],
        failures: druidFailures(this.endpoint, endpoint.tunnelled ? endpoint.identity : undefined),
      });
    this.http = {
      whole: transport(MAX_SOCKETS.whole),
      unread: transport(MAX_SOCKETS.unread),
      cancel: transport(MAX_SOCKETS.cancel),
    };
  }

  public async query(sql: string, opts: DruidQueryOptions): Promise<DruidQueryResult> {
    // Built before the clock starts: an unmappable parameter must be refused
    // without anything leaving the process.
    const answer = new StatementAnswer(
      { send: this.sender("whole", sql, opts), abandon: () => Promise.resolve(), over: () => {} },
      true,
    );
    const rows: DruidRow[] = [];
    const startedAt = performance.now();
    while (!answer.ended) {
      // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
      const read = await answer.read();
      const fieldNames = answer.columns?.fieldNames ?? [];
      for (const row of read) rows.push(toRow(fieldNames, row));
    }
    // Measured, never reported: live-verified, the endpoint answers with the rows
    // and nothing else - no timing in the body and none in the response metadata,
    // only query ids - so timing the exchange here is the only honest number
    // available, and it must not pretend to have come from the server.
    const executionTimeMs = performance.now() - startedAt;
    const { columns, unavailableSegments } = answer;
    return { rows, ...columns!, executionTimeMs, unavailableSegments };
  }

  public start(sql: string, opts: DruidStatementOptions): DruidAnswer {
    const answer = new StatementAnswer(
      {
        send: this.sender("unread", sql, opts, opts.queryId),
        abandon: (sentAt) => (opts.readsOnly ? this.abandon(opts.queryId, sentAt) : Promise.resolve()),
        over: () => this.reading.delete(answer),
      },
      false,
    );
    if (opts.readsOnly) this.reading.add(answer);
    return answer;
  }

  /**
   * One agent statement. The body is written here in full and in a fixed order: the statement, the result format and
   * its header flags, and a context holding exactly the native engine, the caller's query id and the caller's timeout.
   * No parameter is sent and no context key is taken from the caller, so nothing a statement or a previous request
   * names can select another engine. The answer is counted as it streams, and the read stops the moment it passes
   * `maxResponseBytes`.
   */
  public async agentQuery(sql: string, opts: DruidAgentQueryOptions): Promise<DruidQueryResult> {
    const body = JSON.stringify({
      query: sql,
      resultFormat: RESULT_FORMAT,
      ...HEADER_FLAGS,
      context: { engine: AGENT_ENGINE, sqlQueryId: opts.queryId, timeout: opts.timeoutMs },
    });

    const startedAt = performance.now();
    const outcome = await this.send(body, opts.signal, opts.maxResponseBytes);
    const executionTimeMs = performance.now() - startedAt;

    if (!outcome.ok) throw agentFailure(outcome);

    return toQueryResult(parseRows(outcome.text), executionTimeMs, outcome.unavailableSegments);
  }

  /**
   * `DELETE /druid/v2/sql/{id}`: asks the server to stop the statement running under `queryId`. Measured on 37.0.0
   * (capture 03): 202 when a statement held the id, 404 when none does any longer. A statement the Broker computes
   * itself, over inline data, keeps running after a 202, so a cancel ends the wait, and the work only where the data
   * servers do it.
   */
  public async cancel(queryId: string, signal: AbortSignal): Promise<DruidCancelOutcome> {
    const response = await this.http.cancel.request({
      method: "DELETE",
      url: endpointUrl(
        this.origin,
        `${SQL_PATH}/${encodeURIComponent(queryId)}`,
        (message) => new DruidConfigError(message),
      ),
      signal,
      maxResponseBytes: CANCEL_MAX_BYTES,
    });
    if (response.status === CANCEL_ACCEPTED) return "cancelled";
    if (response.status === CANCEL_NOT_FOUND) return "not-found";
    throw envelopeError(parseJson(response.text), `Druid refused the cancel with HTTP ${response.status}`);
  }

  /**
   * Destroys the session's sockets: one HTTP request per statement and no server-side session pinned. Every statement is
   * stopped before any of them ends and gives its socket to one that waits in line, and one that only reads is ended on
   * the server where it was sent. Those are stopped one by one, since only a request that is stopped by itself says that
   * it was never sent. A statement after the close is refused unsent.
   */
  public async close(): Promise<void> {
    const ends = [...this.reading].map((answer) => answer.stop(CLOSED));
    this.http.unread.close();
    this.http.whole.close();
    await Promise.all(ends);
    this.http.cancel.close();
  }

  /**
   * Ends a statement this transport started and nobody reads any more, in a time of its own: the caller's signal is very
   * likely the one that brought us here. One that has ended since is not found, which is as good.
   *
   * The server knows a statement by its id only once it has checked it, and runs one whose end was asked for before that:
   * measured on 37.0.0, up to 10 ms after it was sent to an idle Broker, and more than 30 ms on a busy one. So the end
   * of a statement that has no answer yet is asked for again where it was not found, until `ABANDON_TIMEOUT_MS` after
   * the statement was handed over. No longer, for a Router says "not found" of a statement it ended on another Broker
   * than its default one. A statement that stood in line for a connection for all that time is asked for once.
   */
  private async abandon(queryId: string, sentAt: number | null): Promise<void> {
    const signal = AbortSignal.timeout(ABANDON_TIMEOUT_MS);
    const mayBeUnknown = () => sentAt !== null && performance.now() - sentAt < ABANDON_TIMEOUT_MS;
    try {
      // oxlint-disable-next-line no-await-in-loop -- asked for again only once it was not found.
      while ((await this.cancel(queryId, signal)) === "not-found" && mayBeUnknown()) {
        // oxlint-disable-next-line no-await-in-loop -- the pause before the next one.
        await new Promise((resolve) => setTimeout(resolve, ABANDON_AGAIN_MS));
      }
    } catch {
      // Dropped on purpose: whoever gave the statement up has its page, or the failure it asked about, and either stays
      // true. The connection was closed before this, and the statement's own time limit ends what that did not.
    }
  }

  /**
   * What sends `sql` on the sockets of `kind` and answers once the headers of its answer came: the same request for an
   * answer read whole and for one read as it is asked for.
   *
   * Spec section 6, second half: one signal for the request AND the body read. A response whose headers arrive promptly
   * can still stall mid-body, which a server-side deadline cannot help with, since it only starts counting once the
   * statement was accepted. The caller's own signal bounds it beside the deadline.
   */
  private sender(
    kind: "whole" | "unread",
    sql: string,
    opts: DruidQueryOptions,
    queryId?: string,
  ): AnswerCalls["send"] {
    const body = this.requestBody(sql, opts, queryId);
    return (stopped) =>
      this.http[kind].requestInParts({
        method: "POST",
        url: this.endpoint,
        body,
        signal: AbortSignal.any([
          opts.signal,
          stopped,
          ...(opts.clientDeadlineMs === undefined ? [] : [AbortSignal.timeout(opts.clientDeadlineMs)]),
        ]),
      });
  }

  private requestBody(sql: string, opts: DruidQueryOptions, queryId: string | undefined): string {
    const parameters = (opts.parameters ?? []).map(toParameter);
    const context = {
      ...(opts.timeoutMs === undefined ? {} : { timeout: opts.timeoutMs }),
      ...(queryId === undefined ? {} : { sqlQueryId: queryId }),
    };
    const envelope = JSON.stringify({
      query: sql,
      resultFormat: RESULT_FORMAT,
      ...HEADER_FLAGS,
      // Spec section 6, first half: verified, a `timeout` of 1 ms answers 504 with
      // `category: TIMEOUT` on a statement that otherwise takes milliseconds.
      // Asking the server to stop is what actually frees the cluster's resources;
      // abandoning the request client-side leaves the query running.
      ...(Object.keys(context).length === 0 ? {} : { context }),
    });

    if (parameters.length === 0) return envelope;

    // Spliced structurally - at the envelope's closing brace, whose position is known
    // because `JSON.stringify` just produced it - rather than by matching anything in
    // the text. `parameters` is the only member that can contain a bigint, and
    // `serializeParameters` records why that cannot go through `JSON.stringify`.
    return `${envelope.slice(0, -1)},"parameters":${serializeParameters(parameters)}}`;
  }

  /**
   * The agent's POST of `body` to the SQL endpoint, under the JSON content type the endpoint requires (live-verified: without
   * it the endpoint answers 400 before parsing the SQL), read to at most `maxResponseBytes`. A refused socket, a
   * deadline, a cancel and a body cut short all leave as the seam's own errors (`druidFailures`).
   */
  private async send(body: string, signal: AbortSignal, maxResponseBytes: number): Promise<HttpOutcome> {
    const response = await this.http.whole.request({
      method: "POST",
      url: this.endpoint,
      body,
      signal,
      maxResponseBytes,
    });
    return {
      ok: isSuccess(response.status),
      status: response.status,
      text: response.text,
      unavailableSegments: unavailableSegmentCount(response.headers[RESPONSE_CONTEXT_HEADER]),
    };
  }
}

/**
 * The transport of one session over Druid's SQL endpoint, every socket dialled through the lookup `lookup` answers:
 * the factory the record's open is handed.
 *
 * @throws {DruidConfigError} For a host or port that is not one, before anything is built or sent.
 */
export const openHttpTransport: OpenDruidTransport = (endpoint, lookup) => new DruidHttpTransport(endpoint, lookup);
