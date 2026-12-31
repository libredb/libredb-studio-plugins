/**
 * Trino HTTP transport (issue #424, Phase 2)
 *
 * The only implementation of the {@link TrinoTransport} seam, and the only file
 * in the provider allowed to know the client protocol: its endpoint paths, the
 * generated `X-<Product>-*` header family, the `nextUri` chain a statement is
 * answered through, the positional `data` rows and their declaration, the
 * `updateType`/`updateCount` pair, the `stats` block, the failure document, the
 * warning envelope, and the statuses the protocol says to retry.
 * `tests/unit/seam-guard.test.ts` fails the build the moment any of that appears
 * elsewhere in the package's `src/`, which is what keeps "PrestoDB is one
 * descriptor" true rather than aspirational.
 *
 * Zero runtime dependency: every request goes through the SDK's text transport
 * (`@libredb/provider-sdk/net`), the request Studio's own HTTP providers dial with:
 * an Agent of the session's own for each kind of request, every socket resolved
 * through the lookup the open's egress service answers, no redirect followed, no
 * proxy variable read, the answer read a part at a time and refused past its bound,
 * and the TLS verification stated rather than defaulted. The retries below are the
 * protocol's, on the statuses it names; the SDK itself retries nothing.
 *
 * SIX MEASURED FACTS drive nearly every decision here, all verified against a
 * live Trino 476 on 2026-08-20, and each is the opposite of what a JSON API
 * teaches:
 *
 * 1. A FAILED STATEMENT ANSWERS HTTP 200. A mistyped keyword, a missing table, an
 *    unsupported DDL - every one is a 200 whose document carries a failure. Success
 *    is therefore never inferred from a status, and the failure is read from the
 *    body of a response whose 2xx status calls it fine.
 * 2. THE LOOP TERMINATES ON THE ABSENCE OF THE NEXT LINK, NEVER ON A STATE. Even
 *    `SELECT version()` takes five pages. A page reporting FINISHED can still carry
 *    a link, and measured, the page that finally holds the rows was one of those.
 *    A page with no `data` is mid-flight, not the end.
 * 3. THE DECLARATION AND THE ROWS ARRIVE ON DIFFERENT PAGES. The first three pages
 *    of a statement typically carry neither. The declaration is captured from the
 *    first page that has one and held for the whole exchange.
 * 4. `Authorization: Basic` OVER PLAIN HTTP IS REFUSED, even by a coordinator with
 *    authentication switched off entirely: HTTP 401, `Password not allowed for
 *    insecure authentication`. So a password is a TLS-only credential here, and
 *    sending it over `http://` breaks a connection that would otherwise have worked.
 * 5. A REQUEST THE COORDINATOR REFUSES BEFORE IT IS A STATEMENT ANSWERS PLAIN TEXT.
 *    A missing user header answers 401 with `Basic authentication or
 *    X-Trino-Original-User or X-Trino-User must be sent` - not JSON. Parsing that as
 *    JSON would throw a second, misleading error on top of the first.
 * 6. ABANDONING THE LOOP DOES NOT STOP THE WORK. An aborted exchange leaves the
 *    statement running on the cluster to completion, so every exit path that is not
 *    a completed answer terminates it explicitly.
 */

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
  neverSent,
  onOrigin,
  type TextAnswerInParts,
  type TextResponseWithHeaders,
  type TextTransportWithParts,
  type TransportFailureDetail,
  type TransportFailureKind,
  type TransportFailures,
  type Turn,
} from "@libredb/provider-sdk/net";
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES, ROW_QUEUE_BYTES } from "@libredb/provider-sdk/calls";
import type { SqlGrammar } from "@libredb/provider-sdk/sql";
// A `bigint` column arrives as an UNQUOTED JSON number and this protocol has no
// setting that would quote it, so the raw body is rewritten before it is parsed.
import { quoteUnsafeIntegers } from "@libredb/provider-sdk/values";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { type RowReader, rowReader } from "./containers";
import { TrinoConfigError, TrinoConnectionError } from "./errors";
import { SQL_GRAMMARS } from "./grammar";
import { namesWord } from "./reading";
import { readStatementEnd } from "./statement-end";
import {
  DEFAULT_USER,
  type TrinoAnswer,
  type TrinoDialect,
  type TrinoEndpoint,
  type TrinoErrorCategory,
  type TrinoExecutionStats,
  type OpenTrinoTransport,
  type TrinoQueryOptions,
  type TrinoQueryResult,
  type TrinoRow,
  type TrinoTextResult,
  type TrinoSourceLocation,
  type TrinoTransport,
  TrinoTransportError,
  type TrinoWarning,
  TrinoAnswerTooLargeError,
} from "./transport";

// ============================================================================
// Constants
// ============================================================================

const DEFAULT_HOST = "localhost";

/** Where a statement is submitted. */
const STATEMENT_PATH = "/v1/statement";

/**
 * Where a statement is terminated by id.
 *
 * The protocol offers two cancellations and they are not interchangeable. A
 * DELETE to the current next link ends the statement, but it needs a link the
 * loop may already have consumed; this endpoint needs only the id, which is why
 * it is the one the seam exposes. Measured, it builds a session from the request,
 * so unlike a link DELETE it requires the user header.
 */
const QUERY_PATH = "/v1/query";

/**
 * The statement travels as its own text, with no JSON envelope around it.
 *
 * The endpoint takes exactly one statement with no terminator, and this file is
 * what makes that true of the text it sends: `withoutTerminator` below drops a
 * single trailing semicolon, because measured on 476 `SELECT 1;` is a
 * `SYNTAX_ERROR` (`line 1:9: mismatched input ';'`) where `SELECT 1` succeeds.
 * Nothing else here edits the statement.
 */
const SQL_CONTENT_TYPE = "text/plain";
const JSON_ACCEPT = "application/json";

/**
 * The header family, spelled as SUFFIXES only.
 *
 * Every finished header name is generated as `X-<prefix>-<suffix>` from the
 * dialect, exactly the way `io.trino.client.ProtocolHeaders` generates it server
 * side. No whole header name is written down anywhere in this file, because the
 * moment one is, the second product stops being a descriptor.
 */
const HEADER_SUFFIXES = Object.freeze({
  USER: "User",
  SOURCE: "Source",
  CATALOG: "Catalog",
  SCHEMA: "Schema",
  TIME_ZONE: "Time-Zone",
  /**
   * The transaction a statement runs in, sent on its submission: `NONE` to open one, the id the server answered to
   * run inside it, and absent for autocommit, which is how the editor sends every statement.
   */
  TRANSACTION_ID: "Transaction-Id",
  /** The session properties a statement is sent with, `<name>=<value>`: named only for a dialect that has one to send. */
  SESSION: "Session",
  /** Answered by the statement that opened a transaction, carrying its id. */
  STARTED_TRANSACTION_ID: "Started-Transaction-Id",
  /** Answered `true` by a statement that ended the transaction it ran in. */
  CLEAR_TRANSACTION_ID: "Clear-Transaction-Id",
} as const);

/**
 * The transaction header's value that asks for none yet, which is what lets `START TRANSACTION` open one. Measured on
 * 476: sent with it, `START TRANSACTION READ ONLY` answers the started id; the protocol client sends the same.
 */
const NO_TRANSACTION = "NONE";

/** The clear header's value on a statement that ended its transaction. */
const TRANSACTION_CLEARED = "true";

/** The statements of the agent path's transaction, sent only by this file. */
const BEGIN_READ_ONLY_SQL = "START TRANSACTION READ ONLY";
const ROLLBACK_SQL = "ROLLBACK";

/**
 * What the cluster records as the origin of every statement.
 *
 * Not decoration: it is what appears in `system.runtime.queries.source`, which is
 * how an operator attributes load and how resource groups route it. A cluster
 * whose queries all say "unknown" cannot be operated.
 */
const CLIENT_SOURCE = "libredb-studio";

/**
 * Timestamps render in this zone rather than the cluster's.
 *
 * The protocol's default is "the timezone of the Trino cluster, and not the
 * timezone of the client", so leaving it unset makes the same statement produce
 * different text depending on where the coordinator happens to run. Pinned, so
 * the rendering is a property of the tool rather than of the deployment.
 */
const CLIENT_TIME_ZONE = "UTC";

/**
 * The statuses the protocol names as intermittent, verbatim: "If the client
 * request returns an HTTP 502, 503, or 504, that means there was an intermittent
 * problem processing request and the client should try again in 50-100 ms."
 */
const RETRY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/**
 * "if the request returns a 429 status code, the client should retry the request using the Retry-After header value
 * provided." The SDK's text transport reads that header for every answer, as `retryAfter`.
 */
const THROTTLED_STATUS = 429;

const UNAUTHORIZED_STATUS = 401;
const FORBIDDEN_STATUS = 403;
const NOT_FOUND_STATUS = 404;

/** The middle of the protocol's own 50-100 ms window. */
const RETRY_DELAY_MS = 75;

/**
 * Attempts per REQUEST, not per statement.
 *
 * Bounded because the protocol's retry advice has no bound of its own, and an
 * unbounded one turns a coordinator that is down into a client that never
 * returns. Four attempts spans roughly a quarter second of intermittency, which
 * is what "intermittent" means here; anything longer is an outage the caller
 * should hear about.
 */
const MAX_ATTEMPTS = 4;

/**
 * The longest a throttling instruction is honoured before it is treated as an
 * outage.
 *
 * The header is the server's, and a server asking a browser-driven client to
 * sleep for an hour is a refusal wearing a retry's clothes.
 */
const MAX_RETRY_AFTER_MS = 30_000;
const MILLIS_PER_SECOND = 1_000;

/**
 * A runaway guard on the page loop, not a result limit.
 *
 * The loop's real bound is the caller's signal: the server long-polls each page
 * for about a second, so a legitimately slow statement produces hundreds of
 * pages, and a low cap here would truncate honest work. This exists only so a
 * coordinator that keeps handing out links forever cannot spin a request
 * indefinitely, and hitting it is REPORTED rather than silently accepted - the
 * failure mode being avoided is a truncation nobody was told about.
 */
const MAX_PAGES = 5_000;

/**
 * What a page's body may hold beyond the row bytes a caller's `maxRowBytes` still leaves: the page's own envelope, its
 * id, links, column declaration, progress report and remarks, which the cap does not count. A body is read under that
 * bound as it arrives, so no page larger than the rows still allowed plus this is ever held whole. A page's envelope is
 * a few kilobytes; one past a mebibyte is refused as an answer too large. A refusal, and what a cancel is answered with,
 * is held to it as well.
 */
export const TRINO_PAGE_ENVELOPE_BYTES = 1024 * 1024;

const MIB = 1024 * 1024;

/**
 * The most the rows of an answer that is read whole may take on the wire, over all its pages together: the object tree,
 * a panel, a check. What they parse to takes several times that.
 */
const WHOLE_ANSWER_MAX_MIB = 32;

/**
 * What a page may hold beside its rows where its caller states no cap. More than `TRINO_PAGE_ENVELOPE_BYTES`, because
 * every page repeats the declaration of the columns with a parsed tree of each type, about 200 bytes a column and more
 * for a nested one, and the editor reads tables of thousands of columns.
 */
const PAGE_ENVELOPE_MAX_MIB = 8;

/**
 * How long rows wait on their connection before a coordinator that then cuts it is told as one that would not wait:
 * longer than a host that shows a page takes, and shorter than the idle limits of the servers and proxies on the way.
 */
const LONG_WAIT_MS = 30_000;

/** How long the cancel of a statement given up on may take: whoever gave it up waits for that. */
const ABANDON_TIMEOUT_MS = 5_000;

/**
 * How much of that the first link of a statement may take, which is followed again before the cancel. Presto answers one
 * within a second, and the rest is left to the cancel, which is sent whatever became of the link.
 */
const FOLLOW_AGAIN_TIMEOUT_MS = 3_000;

/**
 * The most requests one session has in flight at once, each on a socket of its own; a further request waits for one.
 *
 * One bound for each kind of request, so that none stands behind another kind. An editor's answer holds its socket
 * while its rows wait to be read, which can be minutes, so its bound is the one of the statements whose rows wait, and
 * the tree, the panels and a cancel must not wait for them. A cancel waits for no rollback either. The reads of the
 * tree and the panels are answered at once, and a panel sends several. A first link that is followed again has as many
 * as the statements that can be given up at once, since Presto may hold each for a second.
 */
const MAX_SOCKETS = Object.freeze({ whole: 8, unread: 16, cancel: 2, again: 24, rollback: 2 });

/** Node's code, which Bun's TLS layer raises too, for a certificate that does not name the host it was checked against. */
const CERTIFICATE_NAME_MISMATCH = "ERR_TLS_CERT_ALTNAME_INVALID";

/** The type and the beginning of a page made for a browser. */
const HTML_TYPE = /^text\/html\b/i;
const HTML_BODY = /^\s*</;

/** How much of a plain-text refusal is quoted back to the user. */
const MESSAGE_LIMIT = 300;

/**
 * The first parts of a page's body are kept, up to this many bytes or the part that has the last of them, to be quoted
 * should it turn out to be no document.
 */
const OPENING_BYTES = 4096;

/**
 * The members of a result document. Frozen and named so no call site spells one
 * twice, and so the seam guard can prove that only this file reads them.
 */
const RESULT_FIELDS = Object.freeze({
  ID: "id",
  /**
   * The whole termination condition. "If present, the URL to use for subsequent
   * GET or DELETE requests. If not present, the query is complete or ended in
   * error."
   */
  NEXT: "nextUri",
  COLUMNS: "columns",
  DATA: "data",
  STATS: "stats",
  ERROR: "error",
  WARNINGS: "warnings",
  UPDATE_TYPE: "updateType",
  UPDATE_COUNT: "updateCount",
  /**
   * Deliberately NOT read. It cancels the running stage rather than the
   * statement, which would leave a half-finished query looking cancelled while
   * the coordinator kept it alive. Recorded here because this file is the record
   * of what the wire contains.
   */
  PARTIAL_CANCEL: "partialCancelUri",
} as const);

/** One declared column. */
const COLUMN_FIELDS = Object.freeze({
  NAME: "name",
  /** The rendered type: `varchar(25)`, `array(integer)`, `row(x integer, y varchar)`. */
  TYPE: "type",
  /**
   * The same type as a parsed tree. NOT read for a label: the rendered form is
   * what a user reads in their own DDL. The cells of a dialect that sends
   * containers as text are read by it.
   */
  SIGNATURE: "typeSignature",
} as const);

/** The failure document, present exactly when the statement failed. */
const ERROR_FIELDS = Object.freeze({
  MESSAGE: "message",
  /** The stable fault name, e.g. `TABLE_NOT_FOUND`. The classifier. */
  NAME: "errorName",
  /** The coarse family, e.g. `USER_ERROR`. The fallback classifier. */
  TYPE: "errorType",
  LOCATION: "errorLocation",
  LINE: "lineNumber",
  COLUMN: "columnNumber",
  /**
   * The Java exception chain, with a stack. Deliberately NOT surfaced here: a
   * `io.trino.spi.TrinoException` and forty frames of ANTLR tell the person who
   * mistyped a keyword nothing, and the message already carries the line and
   * column. Recorded because a later change may want the deepest cause, which is
   * where a connector's own failure hides.
   */
  FAILURE: "failureInfo",
} as const);

/** The execution report the coordinator attaches to every page. */
const STATS_FIELDS = Object.freeze({
  STATE: "state",
  ELAPSED: "elapsedTimeMillis",
  CPU: "cpuTimeMillis",
  QUEUED: "queuedTimeMillis",
  PROCESSED_ROWS: "processedRows",
  PROCESSED_BYTES: "processedBytes",
  PEAK_MEMORY: "peakMemoryBytes",
} as const);

/** One non-fatal remark. */
const WARNING_FIELDS = Object.freeze({
  CODE: "warningCode",
  NAME: "name",
  MESSAGE: "message",
} as const);

/**
 * Fault name -> category, exact match. Only names observed on the live server, or
 * documented as part of the engine's own enum, appear.
 *
 * Measured on 476, one probe per entry that carries a measured note:
 * `SELEKT 1` -> SYNTAX_ERROR; `FROM nosuchcatalog...` -> CATALOG_NOT_FOUND;
 * `tpch.sf1.no_such_table` -> TABLE_NOT_FOUND; a bad projection ->
 * COLUMN_NOT_FOUND; `CREATE TABLE` on the tpch connector -> NOT_SUPPORTED;
 * a DELETE to the running statement -> USER_CANCELED; `CALL
 * system.runtime.kill_query` against one -> ADMINISTRATIVELY_KILLED.
 */
const FAULT_CATEGORIES: Readonly<Record<string, TrinoErrorCategory>> = Object.freeze({
  SYNTAX_ERROR: "syntax",
  CATALOG_NOT_FOUND: "unknown-object",
  SCHEMA_NOT_FOUND: "unknown-object",
  TABLE_NOT_FOUND: "unknown-object",
  COLUMN_NOT_FOUND: "unknown-object",
  FUNCTION_NOT_FOUND: "unknown-object",
  NOT_SUPPORTED: "unsupported",
  PERMISSION_DENIED: "auth",
  USER_CANCELED: "cancelled",
  // The other way a statement stops, and it must not read as an engine fault: its
  // `errorType` is USER_ERROR, so without this row it falls through to the family
  // table and categorises as `engine`. Measured on 476 - a long join killed with
  // `CALL system.runtime.kill_query(query_id => …, message => 'probe')` reports
  // `"errorName":"ADMINISTRATIVELY_KILLED"`, `"errorCode":38`, message "Query killed.
  // Message: probe". That procedure is this provider's own `kill` maintenance
  // operation, so the wrong category would make the monitoring panel report the query
  // it had just stopped as a failure.
  ADMINISTRATIVELY_KILLED: "cancelled",
  EXCEEDED_TIME_LIMIT: "timeout",
});

/**
 * The coarse family a fault name this table has never seen falls back to.
 *
 * `USER_ERROR` becomes `engine` rather than anything more specific on purpose:
 * the family says whose fault it is, not what went wrong, and measured, a
 * mismatched INSERT column list (`TYPE_MISMATCH`) lands here. "The engine refused
 * this statement, and here is what it said" is the honest report; inferring a
 * cause from a blame label would not be.
 */
const FAULT_TYPE_CATEGORIES: Readonly<Record<string, TrinoErrorCategory>> = Object.freeze({
  USER_ERROR: "engine",
  INSUFFICIENT_RESOURCES: "resources",
  INTERNAL_ERROR: "engine",
  EXTERNAL: "engine",
});

// ============================================================================
// Pure helpers
// ============================================================================

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * A page's document or some of its rows, with every integer too wide for a double quoted first.
 *
 * The cost of the rewrite in the document is bounded and stated: a `stats` counter
 * above 2^53 arrives as a string and `numberField` reads it as absent, which needs
 * `processedBytes` past 9 PB in a single statement. An absent statistic is recoverable; a rounded
 * `bigint` in a result row is not, because nothing downstream can tell it happened.
 */
function parseJson(text: string): unknown {
  return JSON.parse(quoteUnsafeIntegers(text));
}

/**
 * Exactly the trivia this may drop: whitespace around ONE semicolon.
 *
 * Trino's grammar has no statement terminator, so a semicolon a caller wrote out
 * of habit is a syntax error rather than a no-op - and this is the second Trino
 * quirk the provider absorbs for a caller rather than reporting. The first is the
 * paging order: the manifest states the `offset-limit` clause, so Studio writes a
 * page as `OFFSET m LIMIT n`, the one order the grammar has; absorbing that and not
 * this would leave a library consumer calling `query("SELECT 1;")` with an
 * engine-specific failure and no hint that the semicolon caused it (#463).
 */
const LONE_TERMINATOR = /^\s*;\s*$/;

/**
 * The statement without the terminator Trino refuses, or the statement unchanged.
 *
 * Deliberately NOT a splitter. The endpoint takes one statement, so
 * `SELECT 1; SELECT 2` has to keep failing the way the engine already fails it -
 * and it does, because a semicolon with code after it belongs to the statement's
 * own text as `readStatementEnd` reads it, leaving no trailing run to match.
 *
 * `readStatementEnd` and not `replace(/;\s*$/, "")` for the reason that module
 * exists (#280): it scans spans, so a `;` inside a literal or inside a trailing
 * comment is not the end of anything. What it reports is the whole trailing run,
 * and only a run that is exactly one semicolon is dropped - which is what leaves a
 * doubled terminator (a second, empty statement) and a comment written after the
 * terminator alone rather than guessed at. `rewritable` is that module's own answer
 * to whether the end may be CUT: it is false where a span never closes, and text
 * nobody can parse is text nobody may edit.
 */
function withoutTerminator(sql: string, grammar: SqlGrammar): string {
  const { end, rewritable } = readStatementEnd(sql, grammar);
  return rewritable && LONE_TERMINATOR.test(sql.slice(end)) ? sql.slice(0, end) : sql;
}

/** A member the document reported as usable text, or null when it reported none. */
function textField(source: Record<string, unknown>, field: string): string | null {
  const value = source[field];
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * A member the document reported as a usable number, or null.
 *
 * Non-finite is refused along with the wrong type: a caller renders these, and
 * `NaN ms` is worse than "unknown".
 */
function numberField(source: Record<string, unknown>, field: string): number | null {
  const value = source[field];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * One line of a server's own words, short enough to render.
 *
 * Refusals arrive as plain text of unbounded length, and a stack trace pasted
 * into a toast is not a message. Collapsing the whitespace first keeps a
 * multi-line body readable on one line.
 */
function summarize(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > MESSAGE_LIMIT ? `${collapsed.slice(0, MESSAGE_LIMIT)}...` : collapsed;
}

/** `<reason>` appended to a message, or nothing when the server said nothing. */
function withDetail(message: string, text: string): string {
  const detail = summarize(text);
  return detail === "" ? message : `${message}: ${detail}`;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    // A retry instruction can ask for tens of seconds, and a caller who aborts
    // must not have to wait out the server's advice before hearing about it.
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason as Error);
      },
      { once: true },
    );
  });
}

// ============================================================================
// Reading a page
// ============================================================================

/**
 * The declared names, made unique, with their rendered types.
 *
 * Measured on 476: `SELECT 1 AS c, 2 AS c` really declares
 * `[{name:"c",...},{name:"c",...}]`, and a row is a record, so the repeat has to
 * be numbered while the row is built or the second column disappears BEFORE the
 * seam rather than after it. A column declared with no name is shown as
 * `(No column name)`, the shared helper's `UNNAMED_FIELD`.
 */
function readColumns(
  page: Record<string, unknown>,
): { names: string[]; types: Record<string, string>; signatures: unknown[] } | null {
  const declared = page[RESULT_FIELDS.COLUMNS];
  if (!Array.isArray(declared)) return null;

  const columns = declared.map((entry) => asRecord(entry) ?? {});
  const names = uniqueFieldNames(columns.map((column) => textField(column, COLUMN_FIELDS.NAME) ?? ""));
  const types = Object.fromEntries(
    names.map((name, index) => [name, textField(columns[index], COLUMN_FIELDS.TYPE) ?? ""]),
  );

  return { names, types, signatures: columns.map((column) => column[COLUMN_FIELDS.SIGNATURE]) };
}

/**
 * Refuses a page whose rows did not come as a list.
 *
 * A page with no rows is the ordinary mid-flight case, not the end of anything.
 * A `data` member that is not an array is the spooling protocol: the client opts
 * into that by advertising an encoding, this one never does, and if a server ever
 * sends it anyway the honest answer is a refusal rather than rows silently read
 * out of a segment index. The alternative is an answer without its rows.
 */
function refuseSegments(dialect: TrinoDialect, page: Record<string, unknown>): void {
  const data = page[RESULT_FIELDS.DATA];
  if (data === undefined || data === null || Array.isArray(data)) return;
  throw new TrinoTransportError(
    "unsupported",
    `${dialect.displayName} answered with spooled result segments, which this client does not request and cannot read`,
  );
}

/**
 * One positional row, as wide as its declaration.
 *
 * A row whose value count differs from its declaration cannot be read by
 * position: padding it would invent nulls and cutting it would drop values,
 * both silently. So it is refused.
 */
function checkedRow(dialect: TrinoDialect, fieldNames: readonly string[], row: unknown): readonly unknown[] {
  if (Array.isArray(row) && row.length === fieldNames.length) return row as unknown[];
  const count = Array.isArray(row) ? row.length : 0;
  throw new TrinoTransportError(
    "engine",
    `${dialect.displayName} answered a row with ${count} values for ${fieldNames.length} columns, so the result cannot be read`,
  );
}

function readStats(page: Record<string, unknown>): TrinoExecutionStats | null {
  const stats = asRecord(page[RESULT_FIELDS.STATS]);
  if (stats === null) return null;

  return {
    state: textField(stats, STATS_FIELDS.STATE),
    elapsedMs: numberField(stats, STATS_FIELDS.ELAPSED),
    cpuMs: numberField(stats, STATS_FIELDS.CPU),
    queuedMs: numberField(stats, STATS_FIELDS.QUEUED),
    processedRows: numberField(stats, STATS_FIELDS.PROCESSED_ROWS),
    processedBytes: numberField(stats, STATS_FIELDS.PROCESSED_BYTES),
    peakMemoryBytes: numberField(stats, STATS_FIELDS.PEAK_MEMORY),
  };
}

/** What a statement whose pages never carried an execution report can honestly say. */
const UNREPORTED_STATS: TrinoExecutionStats = Object.freeze({
  state: null,
  elapsedMs: null,
  cpuMs: null,
  queuedMs: null,
  processedRows: null,
  processedBytes: null,
  peakMemoryBytes: null,
});

/**
 * The remarks on this page.
 *
 * Measured: the same remark is repeated on every page of the exchange, so these
 * are accumulated into a keyed map by the caller rather than concatenated. A
 * remark with no readable message is dropped - an empty row in a warning list
 * tells a user nothing and looks like a bug.
 */
function readWarnings(page: Record<string, unknown>): TrinoWarning[] {
  const warnings = page[RESULT_FIELDS.WARNINGS];
  if (!Array.isArray(warnings)) return [];

  return warnings.flatMap((entry) => {
    const warning = asRecord(entry);
    const message = warning === null ? null : textField(warning, WARNING_FIELDS.MESSAGE);
    if (message === null) return [];

    const code = textField(asRecord(warning?.[WARNING_FIELDS.CODE]) ?? {}, WARNING_FIELDS.NAME);
    return [{ code: code ?? "", message }];
  });
}

function readLocation(error: Record<string, unknown>): TrinoSourceLocation | null {
  // Measured: legitimately null on a NOT_SUPPORTED and absent entirely on a
  // USER_CANCELED, so "no location" is ordinary rather than a parse failure.
  const location = asRecord(error[ERROR_FIELDS.LOCATION]);
  if (location === null) return null;

  const line = numberField(location, ERROR_FIELDS.LINE);
  const column = numberField(location, ERROR_FIELDS.COLUMN);
  return line === null || column === null ? null : { line, column };
}

/**
 * The category the failure document describes.
 *
 * The fault name first, because it says WHAT went wrong; the family second,
 * because it only says whose fault it was. A document with neither becomes
 * `engine`: the engine refused the statement, and that is all that was observed.
 */
function categorize(name: string | null, family: string | null): TrinoErrorCategory {
  if (name !== null && name in FAULT_CATEGORIES) return FAULT_CATEGORIES[name] as TrinoErrorCategory;
  if (family !== null && family in FAULT_TYPE_CATEGORIES) return FAULT_TYPE_CATEGORIES[family] as TrinoErrorCategory;

  return "engine";
}

/**
 * The failure this page reports, or null when it reports none.
 *
 * Nothing here reads a status code, because there is none worth reading: the
 * response carrying this document is an HTTP 200 (fact 1 in the header).
 */
function pageFailure(dialect: TrinoDialect, page: Record<string, unknown>): TrinoTransportError | null {
  const error = asRecord(page[RESULT_FIELDS.ERROR]);
  if (error === null) return null;

  const name = textField(error, ERROR_FIELDS.NAME);
  return new TrinoTransportError(
    // A server with no name of its own for an object that is not there says it in the words of its message.
    name === "SYNTAX_ERROR" && dialect.unknownObject?.test(textField(error, ERROR_FIELDS.MESSAGE) ?? "")
      ? "unknown-object"
      : categorize(name, textField(error, ERROR_FIELDS.TYPE)),
    // The engine's own wording, verbatim: it is the only text that locates the
    // fault for the user, and rewriting it would throw away "line 1:15: Table
    // 'tpch.sf1.no_such_table' does not exist".
    textField(error, ERROR_FIELDS.MESSAGE) ?? `${dialect.displayName} refused the statement`,
    name,
    readLocation(error),
  );
}

// ============================================================================
// Failures that are not statements
// ============================================================================

/**
 * The failure a non-OK response describes.
 *
 * The body is treated as TEXT throughout, never parsed as JSON, because at this
 * layer it is not JSON: measured, a missing user header answers 401 with the
 * plain sentence `Basic authentication or X-Trino-Original-User or X-Trino-User
 * must be sent`, and a wrong path answers 404 with `Error 404 Not Found: HTTP 404
 * Not Found`. Parsing either would throw a second, misleading error on top of the
 * first and lose the sentence that says what to fix.
 */
function responseFailure(
  dialect: TrinoDialect,
  method: Outgoing["method"],
  { status, contentType }: BodyInParts,
  text: string,
): TrinoTransportError {
  const name = dialect.displayName;
  if (status === UNAUTHORIZED_STATUS || status === FORBIDDEN_STATUS) {
    // Presto 0.287 answers a refused sign-in with a page for a browser, which is no sentence to quote.
    if (HTML_TYPE.test(contentType ?? "") || HTML_BODY.test(text)) {
      const reason = status === UNAUTHORIZED_STATUS ? "Unauthorized" : "Forbidden";
      return new TrinoTransportError("auth", `${name} refused the credentials (HTTP ${status} ${reason})`);
    }
    return new TrinoTransportError("auth", withDetail(`${name} refused the credentials (HTTP ${status})`, text));
  }
  // A page is asked for by the link the coordinator gave, so the address is right and the statement is gone.
  if (status === NOT_FOUND_STATUS && method === "GET") {
    return new TrinoTransportError(
      "unreachable",
      withDetail(
        `${name} does not know the statement any more (HTTP 404): its coordinator may have been restarted. Run the statement again`,
        text,
      ),
    );
  }
  if (status === NOT_FOUND_STATUS) {
    return new TrinoTransportError(
      "unreachable",
      withDetail(`${name} has no client protocol endpoint at this address (HTTP 404)`, text),
    );
  }

  return new TrinoTransportError("engine", withDetail(`${name} rejected the request with HTTP ${status}`, text));
}

/**
 * The failure a request the caller's signal stopped describes: a deadline or a cancellation.
 *
 * The SIGNAL is consulted, never what the stop threw, because the thrown value is
 * not reliably abort-shaped: `controller.abort(new Error("the tab closed"))` raises
 * that Error verbatim, and attaching a reason is the normal way to say why a
 * request was cancelled. `AbortSignal.timeout()` aborts with a reason named
 * `TimeoutError`, which is what tells a deadline apart.
 */
function stoppedBy(dialect: TrinoDialect, signal: AbortSignal | undefined): TrinoTransportError {
  const timedOut = signal?.reason instanceof Error && signal.reason.name === "TimeoutError";
  return timedOut ? deadlineFailure(dialect) : cancelledFailure(dialect);
}

function deadlineFailure(dialect: TrinoDialect): TrinoTransportError {
  return new TrinoTransportError("timeout", `${dialect.displayName} did not answer before the deadline`);
}

function cancelledFailure(dialect: TrinoDialect): TrinoTransportError {
  return new TrinoTransportError("cancelled", `The request to ${dialect.displayName} was cancelled`);
}

function unreachableFailure(dialect: TrinoDialect, reason: string): TrinoTransportError {
  return new TrinoTransportError("unreachable", `${dialect.displayName} could not be reached: ${reason}`);
}

/** An answer whose connection ended in the middle of its body. The wait of its rows may be why (`LONG_WAIT_MS`). */
class AnswerCutShortError extends TrinoTransportError {
  constructor(message: string) {
    super("unreachable", message);
    // Its parent's constructor makes every one of its own a plain `TrinoTransportError`.
    Object.setPrototypeOf(this, AnswerCutShortError.prototype);
  }
}

/** The failure of an answer cut short after its rows had waited `waitedMs` to be read. */
function gaveUpWaitingFailure(dialect: TrinoDialect, waitedMs: number): TrinoTransportError {
  const seconds = Math.round(waitedMs / MILLIS_PER_SECOND);
  return new TrinoTransportError(
    "unreachable",
    `The connection to ${dialect.displayName} ended in the middle of the result, whose rows had waited ${seconds} seconds to be read: a coordinator or a proxy in front of it may close one that nobody reads. Run the statement again, and read its rows without a long pause.`,
  );
}

/** The refusal of a row past `PAGE_MAX_BYTES`: Studio shows no page that holds more, so no part of it is read further. */
function rowTooLargeFailure(): TrinoTransportError {
  return new TrinoTransportError(
    "engine",
    `One row of the result is larger than ${PAGE_MAX_BYTES / MIB} MiB and cannot be read here, so the statement was ended on the cluster. Select fewer columns, or a part of the largest value, for example with substr().`,
  );
}

/** The refusal of an answer read whole past `WHOLE_ANSWER_MAX_MIB`. */
function wholeAnswerTooLargeFailure(dialect: TrinoDialect): TrinoTransportError {
  return new TrinoTransportError(
    "engine",
    `${dialect.displayName} answered one of Studio's own reads with more than ${WHOLE_ANSWER_MAX_MIB} MiB of rows, so it was not read to its end. Ask for less at once, such as one schema or one table in the place of a whole catalog.`,
  );
}

/** The refusal of a page that holds more than `PAGE_ENVELOPE_MAX_MIB` beside its rows. */
function envelopeTooLargeFailure(dialect: TrinoDialect): TrinoTransportError {
  return new TrinoTransportError(
    "engine",
    `${dialect.displayName} sent more than ${PAGE_ENVELOPE_MAX_MIB} MiB beside the rows in one response, so it was not read. Select fewer columns.`,
  );
}

/**
 * A response whose body passed the bound its request was read under, built by the SDK's request (`too-large`) and
 * turned by `readRest` into what the caller asked about: a `TrinoAnswerTooLargeError` under a row byte cap, an engine
 * failure under the package's own bound. Never leaves this module.
 */
class BodyPastBoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BodyPastBoundError";
  }
}

function ownCode(value: unknown): unknown {
  return typeof value === "object" && value !== null ? (value as { code?: unknown }).code : undefined;
}

/** Whether what the runtime raised, or the error it wraps, is a certificate that does not name the host checked. */
function isCertificateNameMismatch(cause: unknown): boolean {
  const wrapped = typeof cause === "object" && cause !== null ? (cause as { cause?: unknown }).cause : undefined;
  return ownCode(cause) === CERTIFICATE_NAME_MISMATCH || ownCode(wrapped) === CERTIFICATE_NAME_MISMATCH;
}

/**
 * The SDK request's failures, built as this module's own errors (the SDK's `TransportFailures`), so every throw out of
 * a request is the seam's error but a refused configuration and a refused redirect:
 *
 * - a refused option or request is a `TrinoConfigError`, raised before any socket;
 * - a deadline is the seam's `timeout` and a cancel (the caller's, or the session closed under it) its `cancelled`,
 *   in the legacy provider's sentences;
 * - a body past its bound is `BodyPastBoundError`, which `readRest` turns into the answer the caller asked about;
 * - a refused redirect is the SDK's sentence alone, naming the status and the target's origin, as a
 *   `TrinoConnectionError`, which the legacy provider raised as Studio's connection error;
 * - through an SSH tunnel, a certificate that does not name the far end (`tunnelFarEnd`) is worded naming that far
 *   end, as the legacy provider's `TunnelCertificateNameError` was: the socket dialled the tunnel's local forward, which
 *   is gone once the call ends, and the runtime's own reason lists the names the certificate carries, which come from
 *   the server;
 * - any other TLS or network failure is worded by `describeFetchFailure` over what the runtime raised, and one with no
 *   such cause (a body the server cut short, a refused encoding) carries the SDK's sentence; each is the seam's
 *   `unreachable`, prefixed as the legacy provider prefixed a failed `fetch`.
 *
 * `unreachable` is called only on a transport built with `reportsUnreachable`, which this one is not, so a deadline
 * while the socket was still connecting is the deadline failure, as it was over `fetch`.
 */
function trinoFailures(dialect: TrinoDialect, originUrl: string, tunnelFarEnd: string | undefined): TransportFailures {
  return {
    refusal: (message) => new TrinoConfigError(message),
    failure: (kind: TransportFailureKind, message: string, detail?: TransportFailureDetail) => {
      if (kind === "timeout") return deadlineFailure(dialect);
      if (kind === "aborted") return cancelledFailure(dialect);
      if (kind === "too-large") return new BodyPastBoundError(message);
      if (kind === "redirect") return new TrinoConnectionError(message);
      if (kind === "tls" && tunnelFarEnd !== undefined && isCertificateNameMismatch(detail?.cause)) {
        return unreachableFailure(
          dialect,
          `the server's certificate does not name ${tunnelFarEnd}, the host the SSH tunnel forwards to (${CERTIFICATE_NAME_MISMATCH})`,
        );
      }
      if ((kind === "tls" || kind === "network") && detail?.cause !== undefined && detail.truncated !== true) {
        return unreachableFailure(dialect, describeFetchFailure(detail.cause, originUrl));
      }
      const failure = unreachableFailure(dialect, message);
      return detail?.truncated === true ? new AnswerCutShortError(failure.message) : failure;
    },
    unreachable: () => deadlineFailure(dialect),
  };
}

/**
 * Refuse a link the coordinator handed back unless it sits on the configured origin.
 *
 * The loop follows links from a response body, so it would otherwise send the connection's credential wherever the
 * body points. The refusal names only the two origins: a link's path and query identify a running statement. The SDK's
 * request refuses another origin too, but by its own sentence and as a configuration refusal; this one is the
 * coordinator's answer refused, as the legacy provider worded it.
 */
function rejectForeignLink(link: string, origin: HttpOrigin): void {
  let target: URL;
  try {
    target = new URL(link);
  } catch {
    throw new TrinoConnectionError("The server advertised a link that is not a URL, so it was not followed");
  }

  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new TrinoConnectionError(
      "The server advertised a link that is not an http or https URL, so it was not followed",
    );
  }

  if (onOrigin(target, origin)) return;

  const configured = new URL(endpointUrl(origin, "/", (message) => new TrinoConfigError(message))).origin;
  throw new TrinoConnectionError(
    `The server advertised a link on ${target.origin}, not on ${configured}, the address the connection uses, so it was not followed. A proxy that rewrites the Host header can cause this`,
  );
}

/**
 * How long to wait before retrying this response, or null when it must not be
 * retried.
 *
 * The attempt bound is checked FIRST, so a coordinator that answers 503 forever
 * surfaces its own last 503 rather than a client-invented timeout.
 */
function retryDelayMs(status: number, retryAfter: string | null, attempt: number): number | null {
  if (attempt >= MAX_ATTEMPTS) return null;
  if (RETRY_STATUSES.has(status)) return RETRY_DELAY_MS;
  if (status !== THROTTLED_STATUS) return null;

  // The header is expressed in seconds. A server may also send an HTTP date, and
  // anything unreadable falls back to the protocol's own interval rather than to
  // no wait at all - a 429 answered instantly is a 429 again.
  const seconds = Number(retryAfter);
  if (!Number.isFinite(seconds) || seconds < 0) return RETRY_DELAY_MS;

  return Math.min(seconds * MILLIS_PER_SECOND, MAX_RETRY_AFTER_MS);
}

// ============================================================================
// Transport
// ============================================================================

/** An answer whose body is read as it is asked for. */
type BodyInParts = TextAnswerInParts<TextResponseWithHeaders<string>>;

/** One request: its method, its URL on the connection's origin, its protocol headers and the statement it carries. */
interface Outgoing {
  method: "GET" | "POST" | "DELETE";
  url: string;
  headers: Record<string, string>;
  /** The statement, sent as its own text; absent for a follow-up and a cancel. */
  statement?: string;
  /** Drops the request while it still waits to be sent. */
  untilSent?: AbortSignal;
}

/**
 * The bound a request's body is read under: the caller's `maxRowBytes` (`cap`), the row bytes the pages before it
 * already held (`accepted`), and so what is left of the cap plus a page's envelope. Absent, a page is read under the
 * package's own bounds (`StatementAnswer`), and a refusal's text under a page's envelope.
 */
interface BodyBudget {
  cap: number;
  accepted: number;
}

/** The bound for what a cancel is answered with, which carries no rows: the page envelope allowance alone. */
const CONTROL_BODY_BUDGET: BodyBudget = { cap: 0, accepted: 0 };

/** The most bytes a body read under `budget` may hold. */
function bodyBound({ cap, accepted }: BodyBudget): number {
  return cap - accepted + TRINO_PAGE_ENVELOPE_BYTES;
}

/** The refusal of a body past its budget: its read stopped there, so one byte more is the least that had arrived. */
function bodyPastBudget(budget: BodyBudget): TrinoAnswerTooLargeError {
  return new TrinoAnswerTooLargeError("bytes", budget.accepted + bodyBound(budget) + 1, budget.cap);
}

/** What an answer asks of the session it runs on. */
export interface AnswerCalls {
  readonly dialect: TrinoDialect;
  /**
   * Requests a page: the one `link` names, or with none the statement's submission. One that `starts` the statement, as
   * the submission and the first link do, is not sent any more once the statement is cancelled.
   */
  page(link: string | undefined, budget: BodyBudget | undefined, starts: boolean): Promise<BodyInParts>;
  /**
   * Answers once there is a place for the statement, which it keeps for all its pages. Rejects where it is stopped, and
   * is undefined where the answer is read at once.
   */
  readonly place: (() => Promise<Turn>) | undefined;
  /** Refuses a link that is not on the connection's origin. */
  checkLink(link: string): void;
  /** The names of the two response headers of a transaction. */
  readonly startedTransactionHeader: string;
  readonly clearTransactionHeader: string;
  /**
   * Ends the statement on the cluster. `untaken` is the first link of a statement the cluster may not have taken up: it
   * is followed again, and the end counts only behind its answer. It fails where the cluster did not take the end or
   * did not answer that link.
   */
  abandon(queryId: string, untaken: string | undefined): Promise<void>;
  /**
   * Asks for the end of a statement whose first link is on its way, and tells nothing of the answer: where the cluster
   * has the statement already it would go on, and write, until that link is answered. Where it has not, this ends
   * nothing.
   */
  endAtOnce(queryId: string): void;
}

/** The page being read. */
interface OpenPage {
  readonly body: BodyInParts;
  readonly reader: JsonListReader;
  readonly budget: BodyBudget | undefined;
  /** The bytes of its body so far. */
  bytes: number;
  /** The first of them, to be quoted should the body be no document. */
  opening: Buffer;
  /** The bytes the rows that ended in it took. */
  rowBytes: number;
  /** Whether its unfinished row was said to be a large one. */
  isAnnounced: boolean;
  /** Whether the document up to its rows was read, once they began. */
  isDescribed: boolean;
  /** The bytes its rows take as JSON, counted under a caller's cap only. */
  rowJsonBytes: number;
  /** The longest its rows waited to be read. */
  waitedMs: number;
}

/**
 * One statement and its answer, submitted with the first read and read as its caller asks.
 *
 * Facts 2 and 3 in the header are the whole of it: the chain is followed until the server stops offering a next link,
 * and a page is asked for only once the rows of the one before it were read and more are wanted. A page holds up to
 * 16 MB of data, more as text, and no request makes one smaller, so its body is read in parts too: the rows as they end
 * in it, and the rest of the document once it ended. The declaration is captured from the first page that carries one,
 * and rows that somehow came ahead of it wait for it; the execution report is taken from the latest page that has one,
 * which is the most complete; and the remarks are keyed, because the same remark repeats on every page. A failure comes
 * after the rows of its page, so it is told by the read that finds it, after rows that were answered.
 *
 * Fact 6 holds for every way out but a completed answer: an abort, a deadline, a failure this client raised, a runaway
 * page count and a caller that wants no more rows each end the statement on the cluster.
 */
export class StatementAnswer implements TrinoAnswer {
  ended = false;
  rowBytes = 0;
  rowCount = 0;
  nextRowBytes: number | undefined;
  /** Empty until the coordinator has said it, which it does with the first page. */
  queryId = "";
  fieldNames: string[] | null = null;
  columnTypes: Record<string, string> | null = null;
  operation: string | null = null;
  affectedRows: number | null = null;
  stats: TrinoExecutionStats = UNREPORTED_STATS;
  startedTransactionId: string | null = null;
  endedTransaction = false;
  readonly textPlaces = new Set<number>();

  /** The reader of the rows, where a column holds what has to be read by its type. */
  private rowReader: RowReader | null = null;
  private readonly remarks = new Map<string, TrinoWarning>();
  private readonly calls: AnswerCalls;
  private readonly options: TrinoQueryOptions & { readonly isWhole: boolean };
  private place: Turn | undefined;
  private page: OpenPage | undefined;
  private visited = 0;
  /** Whether a request for a link may have left this process: with none, the cluster never runs the statement. */
  private isFollowed = false;
  /** The link of the page after the ones read. */
  private next: string | undefined;
  /** Rows that came before any declaration of their columns. */
  private undeclared: unknown[] = [];
  /** The bytes the rows of the pages read take as JSON, counted under a caller's cap only. */
  private rowJsonBytes = 0;
  /** When the last read answered. */
  private readAt = 0;
  /** Why nothing more is read, once the answer failed or was let go of. Every read after that fails with it. */
  private over: { readonly reason: unknown } | undefined;
  /** The read that has not answered yet. */
  private reading: Promise<unknown> | undefined;
  /** The end of the statement on the cluster, once it was asked for: whether the cluster took it. */
  private abandoned: Promise<boolean> | undefined;
  /** What a cancel that came before the cluster took the statement up waits for: whether the statement is over. */
  private cancelling: PromiseWithResolvers<boolean> | undefined;
  /** Whether the end was asked for ahead of the first link's answer. */
  private isEndedAtOnce = false;

  constructor(calls: AnswerCalls, options: TrinoQueryOptions & { readonly isWhole: boolean }) {
    this.calls = calls;
    this.options = options;
  }

  get warnings(): TrinoWarning[] {
    return [...this.remarks.values()];
  }

  async read(): Promise<readonly (readonly unknown[])[]> {
    if (this.over !== undefined) throw this.over.reason;
    if (this.ended) return [];
    const reading = this.readOn();
    this.reading = reading;
    try {
      return await reading;
    } finally {
      this.reading = undefined;
    }
  }

  private async readOn(): Promise<readonly (readonly unknown[])[]> {
    this.nextRowBytes = undefined;
    try {
      let read = await this.step();
      // Let go of before the coordinator had said which statement it is: read until it has, so that it can be ended.
      // oxlint-disable-next-line no-await-in-loop -- each step reads the part after the one before.
      while (this.over !== undefined && this.queryId === "") read = await this.step();
      if (this.over !== undefined) throw this.over.reason;
      const { fieldNames } = this;
      if (fieldNames === null) {
        for (const row of read) this.undeclared.push(row);
        if (this.undeclared.length > 0 && (this.ended || this.rowBytes >= ROW_QUEUE_BYTES)) {
          throw new TrinoTransportError(
            "engine",
            `${this.calls.dialect.displayName} sent rows it never declared columns for, so they cannot be read`,
          );
        }
        return [];
      }
      const rows = this.undeclared.length === 0 ? read : [...this.undeclared, ...read];
      this.undeclared = [];
      return rows.map((row) => {
        const checked = checkedRow(this.calls.dialect, fieldNames, row);
        return this.rowReader?.(checked, this.textPlaces) ?? checked;
      });
    } catch (error) {
      this.ended = false;
      const isStopped =
        this.over !== undefined || this.cancelling !== undefined || this.options.signal?.aborted === true;
      const reason = await this.letGo(error, isStopped);
      this.cancelling?.resolve((await this.abandoned) ?? true);
      throw reason;
    }
  }

  async stop(): Promise<boolean> {
    const reason = cancelledFailure(this.calls.dialect);
    if (this.reading === undefined || (this.queryId !== "" && (this.isTakenUp || this.page !== undefined))) {
      await this.letGo(reason);
      return (await this.abandoned) ?? true;
    }
    // The page on its way has the statement's id, or is the first the cluster answers of it: the read that waits for it
    // ends the statement once it came, and is given as long as the cancel is.
    this.over ??= { reason };
    const deadline = AbortSignal.timeout(ABANDON_TIMEOUT_MS);
    const isRead = await Promise.race([
      // Its failure is the caller's of that read.
      this.reading.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        deadline.addEventListener("abort", () => resolve(false), { once: true });
      }),
    ]);
    return isRead && ((await this.abandoned) ?? true);
  }

  async cancel(): Promise<boolean> {
    if (this.ended) return true;
    if (!this.isTakenUp) {
      // A turn later: a first link that still waited for its connection has failed by then, and there is nothing to end.
      setImmediate(() => this.endAtOnce());
      // The read under way sends the end that counts, once the first link was answered.
      this.cancelling ??= Promise.withResolvers<boolean>();
      const deadline = AbortSignal.timeout(ABANDON_TIMEOUT_MS);
      const late = new Promise<boolean>((resolve) => {
        deadline.addEventListener("abort", () => resolve(false), { once: true });
      });
      return Promise.race([this.cancelling.promise, late]);
    }
    const isOver = await this.abandon();
    // One that was not taken is sent again by whoever ends the statement next, unless somebody let go of it meanwhile
    // and waits for the same answer.
    if (!isOver && this.over === undefined) this.abandoned = undefined;
    return isOver;
  }

  /**
   * Whether the cluster has the statement. A coordinator gives a statement its id and runs it only once its first link
   * is followed: until then it answers the end of the statement as done, and ends nothing.
   */
  private get isTakenUp(): boolean {
    return this.visited > 1 || this.fieldNames !== null;
  }

  /** Asks the cluster once to end the statement, and answers whether it took that. */
  private abandon(isStopped = true): Promise<boolean> {
    // Best effort by construction: the statement's own failure is what the caller asked about, and replacing it with
    // "and the cancellation also failed" would hide it.
    // The request for the first link may have been given up on its way, and the cluster takes the statement up from it
    // all the same, after it answered the end of the statement as done. A link that failed by itself is not followed
    // again: its caller is told that the statement failed, and following it could run a statement that never began.
    const untaken = isStopped && this.isFollowed && !this.isTakenUp ? this.next : undefined;
    // The end of a statement that never runs only tidies up, so it is over whether the cluster took that or not.
    const neverRuns = !this.isFollowed && !this.isTakenUp;
    this.abandoned ??= this.calls.abandon(this.queryId, untaken).then(
      () => true,
      () => neverRuns,
    );
    if (untaken !== undefined) this.endAtOnce();
    return this.abandoned;
  }

  /** Asks once for the end of the statement ahead of the answer to its first link, where that link is on its way. */
  private endAtOnce(): void {
    if (this.isEndedAtOnce || !this.isFollowed || this.isTakenUp) return;
    this.isEndedAtOnce = true;
    this.calls.endAtOnce(this.queryId);
  }

  /**
   * Lets go of the page and ends the statement on the cluster, where it had begun there: once, which every call waits
   * for. Answers the first `reason`, which the read that waited and every later one fail with, whatever the cluster
   * said of the statement since.
   */
  private async letGo(reason: unknown, isStopped = true): Promise<unknown> {
    if (this.ended) return reason;
    this.over ??= { reason };
    const { over } = this;
    this.page?.body.close();
    this.page = undefined;
    this.place?.leave();
    if (this.queryId === "") return over.reason;
    await this.abandon(isStopped);
    return over.reason;
  }

  /** Reads on by one part of the page, and to the page after it where that has ended: the rows that ended in the part. */
  private async step(): Promise<unknown[]> {
    this.page ??= await this.turn();
    const { page } = this;
    // Let go of while the page was on its way, which nobody then reads.
    if (this.over !== undefined && this.queryId !== "") throw this.over.reason;
    page.waitedMs = Math.max(page.waitedMs, performance.now() - this.readAt);
    let part: Buffer | null;
    try {
      part = await page.body.read();
    } catch (error) {
      if (!(error instanceof AnswerCutShortError) || page.waitedMs < LONG_WAIT_MS) throw error;
      throw gaveUpWaitingFailure(this.calls.dialect, page.waitedMs);
    }
    this.readAt = performance.now();
    if (part !== null) return this.take(page, part);
    this.finish(page);
    return [];
  }

  /** Requests the page after the ones read. */
  private async turn(): Promise<OpenPage> {
    const { maxRowBytes } = this.options;
    const budget = maxRowBytes === undefined ? undefined : { cap: maxRowBytes, accepted: this.rowJsonBytes };
    const isFirstLink = this.next !== undefined && !this.isTakenUp;
    this.isFollowed ||= isFirstLink;
    // Where it is stopped in the line the request says so, in the words of any other; it is not sent then.
    if (this.next === undefined) this.place = await this.calls.place?.().catch(() => undefined);
    let body: BodyInParts;
    try {
      body = await this.calls.page(this.next, budget, isFirstLink || this.next === undefined);
    } catch (error) {
      if (isFirstLink && neverSent(error)) this.isFollowed = false;
      throw error;
    }
    this.visited += 1;
    if (this.visited > 1 && this.cancelling !== undefined) {
      const { resolve } = this.cancelling;
      this.cancelling = undefined;
      resolve(await this.cancel());
    }
    this.readAt = performance.now();
    const { startedTransactionHeader, clearTransactionHeader } = this.calls;
    this.startedTransactionId ??= body.headers[startedTransactionHeader] ?? null;
    this.endedTransaction ||= body.headers[clearTransactionHeader] === TRANSACTION_CLEARED;
    return {
      body,
      reader: jsonListReader(RESULT_FIELDS.DATA, parseJson),
      budget,
      bytes: 0,
      opening: Buffer.alloc(0),
      rowBytes: 0,
      isAnnounced: false,
      isDescribed: false,
      rowJsonBytes: 0,
      waitedMs: 0,
    };
  }

  /** The rows that ended in `part` of the page's body. */
  private take(page: OpenPage, part: Buffer): unknown[] {
    const { reader, budget } = page;
    if (page.bytes < OPENING_BYTES) {
      page.opening = Buffer.concat([page.opening, part]);
    }
    page.bytes += part.length;
    if (budget !== undefined && page.bytes > bodyBound(budget)) throw bodyPastBudget(budget);

    const rows = this.parsed(page, () => reader.take(part));
    for (const place of reader.textPlaces) this.textPlaces.add(place);
    if (!page.isDescribed) {
      const head = reader.head();
      if (head !== null) {
        page.isDescribed = true;
        this.describe(page, head);
      }
    }
    const rowBytes = page.bytes - reader.unfinished - reader.rest;
    this.rowBytes += rowBytes - page.rowBytes;
    page.rowBytes = rowBytes;
    if (budget === undefined) this.checkHeld(reader);
    if (rows.length > 0) page.isAnnounced = false;
    if (
      !this.options.isWhole &&
      !page.isAnnounced &&
      this.fieldNames !== null &&
      reader.unfinished >= BATCH_MAX_BYTES
    ) {
      page.isAnnounced = true;
      this.nextRowBytes = PAGE_MAX_BYTES;
    }
    if (rows.length === 0) return rows;

    this.rowCount += rows.length;
    // The list's own brackets once, and a comma in the place of each later part's.
    if (budget !== undefined) {
      page.rowJsonBytes += Buffer.byteLength(JSON.stringify(rows)) - (page.rowJsonBytes === 0 ? 0 : 1);
    }
    return rows;
  }

  /** What `read` parses of the page, whose text may be no JSON. */
  private parsed<Read>(page: OpenPage, read: () => Read): Read {
    try {
      return read();
    } catch (error) {
      throw error instanceof SyntaxError ? this.noDocument(page) : error;
    }
  }

  /** Refuses a page whose unfinished row, or what stands beside its rows, takes more than the package holds. */
  private checkHeld({ unfinished, rest }: JsonListReader): void {
    if (rest > PAGE_ENVELOPE_MAX_MIB * MIB) throw envelopeTooLargeFailure(this.calls.dialect);
    if (this.options.isWhole) {
      if (this.rowBytes + unfinished > WHOLE_ANSWER_MAX_MIB * MIB) throw wholeAnswerTooLargeFailure(this.calls.dialect);
    } else if (unfinished > PAGE_MAX_BYTES) throw rowTooLargeFailure();
  }

  /** Reads the statement's id and its columns from the page's document as far as it came: its head, or all of it. */
  private describe(page: OpenPage, text: string): Record<string, unknown> {
    const document = asRecord(this.parsed(page, () => parseJson(text)));
    if (document === null) throw this.noDocument(page);
    if (this.queryId === "") {
      const queryId = textField(document, RESULT_FIELDS.ID);
      if (queryId !== null) {
        this.queryId = queryId;
        // Announced before the answer is complete, because a caller that wants to cancel
        // has to learn the id while the statement is still running.
        this.options.onQueryStarted?.(queryId);
      }
    }
    if (this.fieldNames === null) {
      const declared = readColumns(document);
      this.fieldNames = declared?.names ?? null;
      this.columnTypes = declared?.types ?? null;
      if (this.calls.dialect.containersAsText) this.rowReader = rowReader(declared?.signatures ?? []);
    }
    return document;
  }

  /** Reads what the page says beside its rows, now that its body ended, and whether another follows. */
  private finish(page: OpenPage): void {
    this.page = undefined;
    const { dialect } = this.calls;
    const text = page.reader.end();
    if (text === null) throw this.noDocument(page);
    const document = this.describe(page, text);
    if (this.queryId === "") {
      throw new TrinoTransportError(
        "unreachable",
        `${dialect.displayName} accepted the statement without identifying it, so this is not a coordinator`,
      );
    }

    const failure = pageFailure(dialect, document);
    if (failure !== null) throw failure;
    refuseSegments(dialect, document);

    const { maxRows, maxRowBytes } = this.options;
    if (maxRows !== undefined && this.rowCount > maxRows) {
      throw new TrinoAnswerTooLargeError("rows", this.rowCount, maxRows);
    }
    this.rowJsonBytes += page.rowJsonBytes;
    if (maxRowBytes !== undefined && this.rowJsonBytes > maxRowBytes) {
      throw new TrinoAnswerTooLargeError("bytes", this.rowJsonBytes, maxRowBytes);
    }

    for (const warning of readWarnings(document)) this.remarks.set(`${warning.code}\u0000${warning.message}`, warning);
    this.operation = textField(document, RESULT_FIELDS.UPDATE_TYPE) ?? this.operation;
    this.affectedRows = numberField(document, RESULT_FIELDS.UPDATE_COUNT) ?? this.affectedRows;
    this.stats = readStats(document) ?? this.stats;

    const next = textField(document, RESULT_FIELDS.NEXT);
    if (next === null) {
      this.ended = true;
      this.place?.leave();
      this.cancelling?.resolve(true);
      return;
    }
    if (this.visited >= MAX_PAGES) {
      throw new TrinoTransportError(
        "engine",
        `${dialect.displayName} kept the statement open past ${MAX_PAGES} pages, so the answer was abandoned rather than reported as complete`,
      );
    }
    this.calls.checkLink(next);
    this.next = next;
  }

  private noDocument(page: OpenPage): TrinoTransportError {
    return new TrinoTransportError(
      "unreachable",
      withDetail(
        `${this.calls.dialect.displayName} answered something that is not a client protocol document`,
        page.opening.toString("utf8"),
      ),
    );
  }
}

/** What `answer`, read to its end, says beside its rows. */
function reportOf(answer: StatementAnswer): Omit<TrinoQueryResult, "rows"> {
  const { fieldNames, columnTypes, queryId, operation, affectedRows, warnings, stats, endedTransaction } = answer;
  return { fieldNames, columnTypes, queryId, operation, affectedRows, warnings, stats, endedTransaction };
}

export class TrinoHttpTransport implements TrinoTransport {
  public readonly dialect: TrinoDialect;

  private readonly origin: HttpOrigin;
  private readonly user: string;
  private readonly catalog: string | undefined;
  private readonly schema: string | undefined;
  /**
   * The session's requests, by what becomes of the answer: read whole at once, read as an editor's rows are asked for,
   * a cancel's, a first link's that is followed again, or a rollback's. Each kind has its own Agent and bound
   * (`MAX_SOCKETS`), and every socket is dialled through the open's egress lookup.
   */
  private readonly http: Readonly<Record<keyof typeof MAX_SOCKETS, TextTransportWithParts<TextResponseWithHeaders>>>;
  /**
   * An editor's answer's place, from its submission to its last page: as many as there are sockets for them. The host
   * reads one large page at a time: without a place of its own the answer it reads would wait for its next page behind
   * those that wait for it, until their time is over.
   */
  private readonly places = createLine(MAX_SOCKETS.unread);
  /** Aborted once no statement is submitted any more. */
  private readonly submitting = new AbortController();

  /**
   * Builds the session's requests: the origin validated, and on HTTPS the server's certificate verified against the
   * runtime's trust store and checked against `endpoint.identity`, the connection's host or the SSH tunnel's far end,
   * never the local forward the socket dials. That is what the legacy provider's `fetch` did on every TLS mode but
   * `disable`, so the package is never weaker. The constructor opens nothing; the lookup source is asked once, here,
   * for the host the transport dials, and a refusal it throws leaves the constructor as thrown.
   *
   * @throws {TrinoConfigError} For a host or port that is not one, before anything is built or sent.
   * @throws {TrinoTransportError} Of category `auth`, for a password over plain HTTP (fact 4).
   */
  constructor(dialect: TrinoDialect, endpoint: TrinoEndpoint, lookup: LookupSource) {
    this.dialect = dialect;
    const refusal = (message: string) => new TrinoConfigError(message);
    this.origin = httpOrigin(endpoint.secure ? "https" : "http", endpoint.host, endpoint.port, refusal);
    this.user = endpoint.user ?? DEFAULT_USER;
    // The connection's `database` holds the CATALOG, the way a PostgreSQL
    // connection pins one database. It is a default for unqualified names, not a
    // boundary: a fully qualified statement still reaches any catalog the session
    // can see.
    this.catalog = endpoint.catalog;
    this.schema = endpoint.schema;

    const password = endpoint.password;
    // Fact 4, measured on Trino: a password over plain HTTP is refused by the coordinator
    // itself - HTTP 401, "Password not allowed for insecure authentication" - even
    // with authentication switched off, because "All authentication requires
    // secure connections using TLS". Both other options are worse than refusing
    // here. Sending it anyway turns a connection that would have worked into a 401
    // on every statement; dropping it silently lets a user believe a credential is
    // in force when nothing is authenticating them at all.
    if (password !== undefined && password !== "" && !endpoint.secure) {
      throw new TrinoTransportError(
        "auth",
        `${dialect.noPlainPassword ?? `${dialect.displayName} refuses a password over plain HTTP`}. Enable TLS on the connection, or remove the password to connect as an unauthenticated user.`,
      );
    }
    // The credential travels on every request, unlike the protocol headers: the
    // "first POST only" rule is about the `X-<Product>-*` family, and a coordinator
    // behind TLS authenticates each request on its own.
    const authorization =
      password === undefined || password === ""
        ? undefined
        : `Basic ${Buffer.from(`${this.user}:${password}`).toString("base64")}`;

    const answered = lookup(this.origin.host);
    const shared = {
      origin: this.origin,
      tls: endpoint.secure ? { rejectUnauthorized: true, identity: endpoint.identity } : null,
      headers: { accept: JSON_ACCEPT, ...(authorization === undefined ? {} : { authorization }) },
      // The protocol headers a request may carry, each generated from the dialect's prefix.
      requestHeaderNames: [
        HEADER_SUFFIXES.USER,
        HEADER_SUFFIXES.SOURCE,
        HEADER_SUFFIXES.CATALOG,
        HEADER_SUFFIXES.SCHEMA,
        HEADER_SUFFIXES.TIME_ZONE,
        HEADER_SUFFIXES.TRANSACTION_ID,
        ...(dialect.offsetProperty === undefined ? [] : [HEADER_SUFFIXES.SESSION]),
      ].map((suffix) => this.header(suffix)),
      // The two answers of a transaction, the only response headers this protocol reads.
      responseHeaderNames: [
        this.header(HEADER_SUFFIXES.STARTED_TRANSACTION_ID),
        this.header(HEADER_SUFFIXES.CLEAR_TRANSACTION_ID),
      ],
      lookup: () => answered,
      failures: trinoFailures(
        dialect,
        endpointUrl(this.origin, "/", refusal),
        endpoint.tunnelled ? endpoint.identity : undefined,
      ),
    };
    this.http = {
      whole: createTextTransport({ ...shared, maxSockets: MAX_SOCKETS.whole }),
      unread: createTextTransport({ ...shared, maxSockets: MAX_SOCKETS.unread }),
      cancel: createTextTransport({ ...shared, maxSockets: MAX_SOCKETS.cancel }),
      again: createTextTransport({ ...shared, maxSockets: MAX_SOCKETS.again }),
      rollback: createTextTransport({ ...shared, maxSockets: MAX_SOCKETS.rollback }),
    };
  }

  public async query(sql: string, options: TrinoQueryOptions = {}): Promise<TrinoQueryResult> {
    return (await this.whole(sql, options, options.transactionId)).result;
  }

  public async queryAsText(sql: string, options: TrinoQueryOptions = {}): Promise<TrinoTextResult> {
    const rowTexts: Buffer[] = [];
    const answer = await this.readWhole("whole", sql, options, options.transactionId, (rows) => {
      if (rows.length > 0) rowTexts.push(Buffer.from(JSON.stringify(rows)));
    });
    return { rowTexts, textPlaces: answer.textPlaces, ...reportOf(answer) };
  }

  public start(sql: string, options: TrinoQueryOptions = {}): TrinoAnswer {
    return this.answerTo("unread", sql, options, options.transactionId, false);
  }

  public async beginReadOnlyTransaction(signal?: AbortSignal, untilSent?: AbortSignal): Promise<string> {
    const options = {
      signal,
      maxRowBytes: this.dialect.transactionRowBytes ?? 0,
      ...(untilSent === undefined ? {} : { untilSent }),
    };
    const kind = untilSent === undefined ? "whole" : "unread";
    const { startedTransactionId } = await this.whole(BEGIN_READ_ONLY_SQL, options, NO_TRANSACTION, kind);
    if (startedTransactionId === null) {
      throw new TrinoTransportError(
        "engine",
        `${this.dialect.displayName} answered ${BEGIN_READ_ONLY_SQL} without starting a transaction`,
      );
    }
    return startedTransactionId;
  }

  public async rollback(transactionId: string, signal?: AbortSignal): Promise<void> {
    // It ends something, so it waits for no read, and is sent once no statement is any more.
    const { result } = await this.whole(
      ROLLBACK_SQL,
      { signal, maxRowBytes: this.dialect.transactionRowBytes ?? 0 },
      transactionId,
      "rollback",
    );
    if (!result.endedTransaction) {
      throw new TrinoTransportError(
        "engine",
        `${this.dialect.displayName} answered ${ROLLBACK_SQL} without ending the transaction`,
      );
    }
  }

  /**
   * One statement read to its end, its rows keyed by their columns' names, and the transaction it started, if any,
   * under `transaction` as the transaction header, or none when it is undefined, on the sockets of `kind`.
   */
  private async whole(
    sql: string,
    options: TrinoQueryOptions,
    transaction: string | undefined,
    kind: keyof typeof MAX_SOCKETS = "whole",
  ): Promise<{ result: TrinoQueryResult; startedTransactionId: string | null }> {
    const rows: TrinoRow[] = [];
    const answer = await this.readWhole(kind, sql, options, transaction, (read, names) => {
      for (const row of read) rows.push(Object.fromEntries(names.map((name, column) => [name, row[column]])));
    });
    return { result: { rows, ...reportOf(answer) }, startedTransactionId: answer.startedTransactionId };
  }

  /** Reads the answer to `sql` to its end, and tells `take` the rows of each part, in the order of their names. */
  private async readWhole(
    kind: keyof typeof MAX_SOCKETS,
    sql: string,
    options: TrinoQueryOptions,
    transaction: string | undefined,
    take: (rows: readonly (readonly unknown[])[], names: readonly string[]) => void,
  ): Promise<StatementAnswer> {
    const answer = this.answerTo(kind, sql, options, transaction, true);
    while (!answer.ended) {
      // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
      const rows = await answer.read();
      take(rows, answer.fieldNames ?? []);
    }
    return answer;
  }

  /** The answer to `sql`, which is submitted with its first read, on the sockets of `kind`. */
  private answerTo(
    kind: keyof typeof MAX_SOCKETS,
    sql: string,
    options: TrinoQueryOptions,
    transaction: string | undefined,
    isWhole: boolean,
  ): StatementAnswer {
    // The cluster runs a statement once it has it, whoever still waits for the answer.
    const submitting = this.submitting.signal;
    const untilSent = options.untilSent === undefined ? submitting : AbortSignal.any([submitting, options.untilSent]);
    const submission: Outgoing = {
      method: "POST",
      url: this.endpoint(STATEMENT_PATH),
      headers: this.submitHeaders(sql, options, transaction),
      ...(kind === "rollback" ? {} : { untilSent }),
      statement: withoutTerminator(sql, SQL_GRAMMARS[this.dialect.id]),
    };
    return new StatementAnswer(
      {
        dialect: this.dialect,
        page: (link, budget, starts) =>
          this.send(
            this.http[kind],
            link === undefined
              ? submission
              : {
                  method: "GET",
                  url: link,
                  headers: {},
                  ...(starts && options.untilSent !== undefined ? { untilSent: options.untilSent } : {}),
                },
            options.signal,
            budget,
          ),
        place:
          kind === "unread"
            ? () =>
                this.places.enter(
                  options.signal === undefined ? untilSent : AbortSignal.any([untilSent, options.signal]),
                )
            : undefined,
        checkLink: (link) => rejectForeignLink(link, this.origin),
        startedTransactionHeader: this.header(HEADER_SUFFIXES.STARTED_TRANSACTION_ID),
        clearTransactionHeader: this.header(HEADER_SUFFIXES.CLEAR_TRANSACTION_ID),
        abandon: (queryId, untaken) => this.abandon(queryId, untaken),
        endAtOnce: (queryId) => {
          // What it is answered tells nothing: the end that counts is sent behind the link's answer.
          this.cancel(queryId, AbortSignal.timeout(ABANDON_TIMEOUT_MS)).catch(() => {});
        },
      },
      { ...options, isWhole },
    );
  }

  /**
   * Terminates a statement by id with a DELETE to the query endpoint, which builds a session from the request and so
   * carries the session headers.
   */
  public async cancel(queryId: string, signal?: AbortSignal): Promise<void> {
    const answer = await this.send(
      this.http.cancel,
      {
        method: "DELETE",
        url: this.endpoint(`${QUERY_PATH}/${encodeURIComponent(queryId)}`),
        headers: this.sessionHeaders(),
      },
      signal,
      CONTROL_BODY_BUDGET,
    );
    await this.readRest(answer, CONTROL_BODY_BUDGET);
  }

  public stopSubmitting(): void {
    this.submitting.abort();
  }

  /**
   * Destroys the session's sockets. One exchange per statement and no session pinned on the coordinator, so nothing
   * else is released; a request made after it is refused as cancelled, before any socket.
   */
  public close(): Promise<void> {
    for (const transport of Object.values(this.http)) transport.close();
    return Promise.resolve();
  }

  /** Terminate a statement this transport started, after `untaken`, its first link, was followed again. */
  private async abandon(queryId: string, untaken: string | undefined): Promise<void> {
    // Deliberately no signal of the caller: it is very likely the aborted one that
    // brought us here, and passing it would abort the cleanup too.
    const signal = AbortSignal.timeout(ABANDON_TIMEOUT_MS);
    if (untaken === undefined) return this.cancel(queryId, signal);
    const following = this.followAgain(untaken);
    // The end is sent whatever the link answers, and is known to have ended the statement only where it did answer.
    await following.catch(() => {});
    await this.cancel(queryId, signal);
    await following;
  }

  /** Asks for a statement's first link again and reads nothing of the answer: with it the cluster has the statement. */
  private async followAgain(link: string): Promise<void> {
    const signal = AbortSignal.timeout(FOLLOW_AGAIN_TIMEOUT_MS);
    (await this.send(this.http.again, { method: "GET", url: link, headers: {} }, signal, undefined)).close();
  }

  /**
   * Protocol headers, generated from the dialect's prefix exactly the way the
   * server generates them.
   *
   * Sent only on the submission: the protocol states the headers "are only
   * required in the initial POST request, and not when following the nextUri
   * links".
   */
  private submitHeaders(
    sql: string,
    options: TrinoQueryOptions,
    transaction: string | undefined,
  ): Record<string, string> {
    const catalog = options.unpinned ? undefined : (options.catalog ?? this.catalog);
    const schema = options.unpinned ? undefined : (options.schema ?? this.schema);
    const { offsetProperty } = this.dialect;
    return {
      ...(transaction === undefined ? {} : { [this.header(HEADER_SUFFIXES.TRANSACTION_ID)]: transaction }),
      ...this.sessionHeaders(),
      [this.header(HEADER_SUFFIXES.TIME_ZONE)]: CLIENT_TIME_ZONE,
      ...(catalog === undefined || catalog === "" ? {} : { [this.header(HEADER_SUFFIXES.CATALOG)]: catalog }),
      ...(schema === undefined || schema === "" ? {} : { [this.header(HEADER_SUFFIXES.SCHEMA)]: schema }),
      ...(offsetProperty === undefined || !namesWord(sql, "OFFSET")
        ? {}
        : { [this.header(HEADER_SUFFIXES.SESSION)]: `${offsetProperty}=true` }),
    };
  }

  /**
   * What identifies the session: the user and who we are. The credential and the accepted type are the connection's
   * own headers, sent on every request.
   */
  private sessionHeaders(): Record<string, string> {
    return {
      [this.header(HEADER_SUFFIXES.USER)]: this.user,
      [this.header(HEADER_SUFFIXES.SOURCE)]: CLIENT_SOURCE,
    };
  }

  /**
   * `X-<Product>-<Suffix>`, never written down whole, in the lower case the SDK's request names a header in (a header
   * name is case-insensitive on the wire).
   */
  private header(suffix: string): string {
    return `X-${this.dialect.headerPrefix}-${suffix}`.toLowerCase();
  }

  /** The URL of `path` on the connection's origin. */
  private endpoint(path: string): string {
    return endpointUrl(this.origin, path, (message) => new TrinoConfigError(message));
  }

  /**
   * One request, retried while the protocol says the failure was intermittent, answered once the head of a 2xx came,
   * its body still to be read.
   *
   * A refusal is retried by its status, whatever its body holds, and the body of the last one is read as text, under
   * the caller's budget or a page's envelope. The SDK's request takes a signal on every request; one the caller did not
   * give is a signal that never fires, made for this request alone.
   */
  private async send(
    transport: TextTransportWithParts<TextResponseWithHeaders>,
    outgoing: Outgoing,
    signal: AbortSignal | undefined,
    budget: BodyBudget | undefined,
  ): Promise<BodyInParts> {
    for (let attempt = 1; ; attempt += 1) {
      const asking = transport.requestInParts({
        method: outgoing.method,
        url: outgoing.url,
        headers: outgoing.headers,
        ...(outgoing.statement === undefined
          ? {}
          : { textBody: { contentType: SQL_CONTENT_TYPE, text: outgoing.statement } }),
        signal: signal ?? new AbortController().signal,
        ...(outgoing.untilSent === undefined ? {} : { signalUntilSent: outgoing.untilSent }),
      });
      // oxlint-disable-next-line no-await-in-loop -- an attempt is sent only once the one before it was refused.
      const answer = await asking.catch((error: unknown) => {
        // `neverSent` speaks of this attempt alone, and the one before it was sent.
        throw attempt > 1 && neverSent(error) ? stoppedBy(this.dialect, signal) : error;
      });
      if (answer.status >= 200 && answer.status < 300) return answer;

      const wait = retryDelayMs(answer.status, answer.retryAfter, attempt);
      if (wait === null) {
        // oxlint-disable-next-line no-await-in-loop -- the last answer: this throws.
        throw responseFailure(this.dialect, outgoing.method, answer, await this.readRest(answer, budget));
      }
      answer.close();

      try {
        // oxlint-disable-next-line no-await-in-loop -- the protocol's own interval before the next attempt.
        await delay(wait, signal);
      } catch {
        // The wait rejects only when the caller's signal stops it.
        throw stoppedBy(this.dialect, signal);
      }
    }
  }

  /** The body of an answer that carries no rows, a refusal's or a cancel's, as one text within its bound. */
  private async readRest(answer: BodyInParts, budget: BodyBudget | undefined): Promise<string> {
    const bound = budget === undefined ? TRINO_PAGE_ENVELOPE_BYTES : bodyBound(budget);
    try {
      return await answer.rest(bound);
    } catch (error) {
      if (!(error instanceof BodyPastBoundError)) throw error;
      if (budget !== undefined) throw bodyPastBudget(budget);
      throw new TrinoTransportError(
        "engine",
        `${this.dialect.displayName} rejected the request with HTTP ${answer.status} in more than ${bound} bytes, so its reason was not read`,
      );
    }
  }
}

/** The transport the record opens every session with: the client protocol over the SDK's text transport. */
export const openHttpTransport: OpenTrinoTransport = (dialect, endpoint, lookup) =>
  new TrinoHttpTransport(dialect, endpoint, lookup);
