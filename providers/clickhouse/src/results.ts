/**
 * One answer of ClickHouse's HTTP interface read into the seam's result, and the
 * only module of the package that knows how that interface encodes a result: the
 * envelope the request asks for, the four response headers a result is read
 * with, and the exception text of a failure.
 *
 * An answer is read whole (`readResponse`, `readWhole`) where its caller needs all
 * of it at once, and otherwise as its rows are asked for (`readInParts`), so a
 * large one never stands in memory. Both make a row with `rowValues`.
 *
 * Three measured shapes drive nearly every decision below, and all three are the
 * opposite of what a JSON API teaches:
 *
 * - A failure before the first bytes went out is a real status code. One after
 *   them is told in the body: behind a fence (`exceptionFences`), or in a member
 *   of the envelope (`parseEnvelope`).
 * - An error body is plain TEXT even when the content type says
 *   `application/json`, unless the server writes exceptions into the envelope.
 * - A successful write answers 200 with NO body, and its row count lives only in
 *   a header, so an empty body is success rather than an error.
 *
 * What a row carries is positional on the wire and keyed here, each value under
 * the unique name the SDK's `uniqueFieldNames` gave its column, and
 * `positionalRows` reads the keyed rows back in column order for an answer whose
 * rows are positional.
 */
import {
  BATCH_MAX_BYTES,
  PAGE_MAX_BYTES,
  ROW_QUEUE_BYTES,
  ROW_QUEUE_ROWS,
  type RowBatch,
} from "@libredb/provider-sdk/calls";
import { type AnswerParts, type JsonListReader, jsonListReader } from "@libredb/provider-sdk/net";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { compactRecord } from "@libredb/provider-sdk/values";
import {
  ClickHouseBodyLimitError,
  type ClickHouseComingRows,
  ClickHouseCutAnswerError,
  type ClickHousePartsResult,
  type ClickHouseQueryResult,
  type ClickHouseRow,
  ClickHouseTransportError,
} from "./transport";

/**
 * The envelope this module parses, asked for per statement instead of appended
 * to the user's SQL, so what the editor sends is what the server parses.
 *
 * JSONCompact and not JSON, because only a positional row keeps every value.
 * Measured on 26.7.1.1315: the engine qualifies a joined column itself (`b.x`),
 * and that name can collide with a column already called `b.x`, so
 * `SELECT a.x, b.x, 3 AS \`b.x\` FROM (SELECT 1 AS x) a, (SELECT 2 AS x) b`
 * declares `b.x` twice. Under JSON the row is the object
 * `{"x": 1,"b.x": 2,"b.x": 3}` and JSON.parse keeps only 3; under JSONCompact it
 * is `[1, 2, 3]`, with the same `meta` and the same 64-bit and Decimal quoting.
 */
const RESPONSE_FORMAT = "JSONCompact";

/**
 * The request parameters every statement is sent with, after the caller's own settings so none of them can change
 * them: this module reads the answer they ask for and no other.
 *
 * - `default_format`: the envelope above.
 * - `output_format_json_quote_64bit_integers`: without it a UInt64 arrives as an unquoted JSON number and JSON.parse
 *   rounds 18446744073709551615 to ...552000. Quoted, it arrives as a string.
 * - `output_format_json_quote_decimals`: the same rounding for Decimal, which the setting above does not cover:
 *   measured on 26.9.9.28, a Decimal(38,10) holding 12345678901234567890.1234567891 arrived unquoted and was shown as
 *   12345678901234567000. Measured 2026-09-19 on 26.8.6.5 through Studio's row editor, with two rows one unit
 *   apart in the last place read back as `JSON.parse` leaves them: `Decimal(15, 6)` 123456789.012345 and ...346
 *   stayed two doubles and `WHERE k = ...345` matched its own row; `Decimal(18, 6)` 123456789012.345678 and ...679
 *   both became 123456789012.34567, which matched both rows; `Decimal(38, 10)` the same at 26 digits. So a declared
 *   precision of fifteen or fewer cannot round, and the editor refuses a decimal key past it.
 * - `output_format_json_quote_denormals`: JSON has no number for inf, -inf or nan, and without it ClickHouse writes
 *   them as `null`: measured on 26.9.18.11, a non-Nullable Float64 holding inf was shown as NULL. Quoted, they arrive
 *   as the strings "inf", "-inf" and "nan", which the rows read as words by the column's declared type.
 */
export const RESPONSE_PARAMETERS: Readonly<Record<string, string>> = Object.freeze({
  default_format: RESPONSE_FORMAT,
  output_format_json_quote_64bit_integers: "1",
  output_format_json_quote_decimals: "1",
  output_format_json_quote_denormals: "1",
});

/** The response headers a result is read with, in lower case. */
const SUMMARY_HEADER = "x-clickhouse-summary";
const FORMAT_HEADER = "x-clickhouse-format";
const EXCEPTION_CODE_HEADER = "x-clickhouse-exception-code";
/**
 * Sent on every response, successful ones included, so the client can tell a
 * genuine mid-stream exception trailer from result data that merely looks like
 * one. See `midstreamError`.
 */
const EXCEPTION_TAG_HEADER = "x-clickhouse-exception-tag";

/**
 * Every header `readResponse` reads, a literal list, so the request that answers it names exactly these and no other,
 * and its answer is typed by these four names.
 */
export const RESPONSE_HEADERS = Object.freeze([
  SUMMARY_HEADER,
  FORMAT_HEADER,
  EXCEPTION_CODE_HEADER,
  EXCEPTION_TAG_HEADER,
] as const);

/** One of the four response headers a result is read with. */
export type ResponseHeaderName = (typeof RESPONSE_HEADERS)[number];

const MIB = 1024 * 1024;

/**
 * The most text one row may take, as ClickHouse sends it: a page of Studio, which refuses a larger row. It is also the
 * bound of what follows the rows, since a statement `WITH TOTALS` has a row there.
 */
const ROW_MAX_BYTES = PAGE_MAX_BYTES;

/** The most text the columns may take, which stand before the first row: over 100,000 of them with long names. */
const COLUMNS_MAX_BYTES = 16 * MIB;

/** The most text a statement with a `FORMAT` of its own is answered with, since it is one cell. */
const OWN_FORMAT_MAX_BYTES = 16 * MIB;

/** How much is kept of a failed statement's body, and of an exception behind a fence. */
const FAILURE_MAX_BYTES = MIB;

/** What a row past `ROW_MAX_BYTES` is answered with. */
export const ROW_TOO_LARGE =
  "One row of the result, or its totals, takes more than 32 MiB and cannot be read here. Select fewer or smaller columns, for example a part of the largest value with substring(), or its size with length().";

/** What a column list past `COLUMNS_MAX_BYTES` is answered with. */
export const COLUMNS_TOO_LARGE =
  "The names and types of the result's columns take more than 16 MiB and cannot be read here. Select fewer columns.";

/** What a text past `OWN_FORMAT_MAX_BYTES` is answered with. */
export const OWN_FORMAT_TOO_LARGE =
  "The statement's own FORMAT answers its result as one text, and this one is larger than 16 MiB. Select fewer rows, or leave FORMAT out and export the result.";

/**
 * How long an answer has to have waited here before a cut of it is told together with that wait. Far under the server's
 * 30 s, which its administrator can lower.
 */
const WAIT_WORTH_TELLING_MS = 5_000;

const UNPARSABLE_JSON = "ClickHouse announced a JSON result the client could not parse";

/**
 * Trailing build metadata on an exception message: `... (SYNTAX_ERROR) (version
 * 26.7.1.1315 (official build))`. Optional: an authentication failure carries no
 * version at all. It is noise to the person who mistyped a table name, so it is
 * stripped before the message is shown.
 */
const VERSION_SUFFIX = /\(version [^()]*(?:\([^()]*\))?\)$/;

/** `Code: 62.` at the head of every exception body. */
const CODE_PREFIX = /^Code:\s*(\d+)\./;

/**
 * The same marker anywhere in the body, used to drop a partial result that precedes
 * it.
 *
 * JSON output is buffered so the server can count `rows`, which means a statement
 * that fails part-way through can still be answered with a real error STATUS and the
 * half-built body in front of the exception. Measured on 26.7.1: that response is
 * `500` carrying `X-ClickHouse-Exception-Code: 395`, a `meta`/`data` prefix and -
 * unlike the streamed case - NO `__exception__` fence to cut on.
 *
 * Deliberately not anchored to a line start. Whether a newline precedes the exception
 * depends on how much of a row had already been written, so an anchored pattern
 * fails for exactly the longer bodies that most need trimming.
 */
const CODE_ANYWHERE = /Code:\s*\d+\./;

/** The exception name ClickHouse puts last: `... (UNKNOWN_TABLE)`. */
const EXCEPTION_NAME = /\(([A-Z][A-Z0-9_]*)\)\s*$/;

/** A header that is nothing but digits. */
const INTEGER_HEADER = /^\s*(\d+)\s*$/;

/** One answer of the HTTP interface, its body read whole, and its headers read by lower-case name. */
export interface ClickHouseResponse {
  readonly status: number;
  /** The named header's value, or undefined where the response carried none. */
  readonly header: (name: ResponseHeaderName) => string | undefined;
  readonly text: string;
}

/** An answer whose body is read as it is asked for, as the request hands it over. */
export interface ClickHouseResponseInParts
  extends Omit<ClickHouseResponse, "text">, Pick<AnswerParts, "read" | "close"> {}

interface EnvelopeColumn {
  name: string;
  type: string;
}

/**
 * The JSON envelope, documented here in full because this module is the record of
 * what the wire looks like. Members are `unknown` where the code guards them: the
 * shape is what the server promised, not what a proxy is guaranteed to deliver.
 */
interface ClickHouseJsonEnvelope {
  meta?: unknown;
  data?: unknown;
  statistics?: { elapsed?: unknown };
  /**
   * The exception a statement failed with, in the words it has behind a fence, written by a server whose
   * `http_write_exception_in_output_format` is on: the envelope then ends as a complete one does, under status 200 where
   * rows had gone out. Off by default on 26.7.1.1315, and on by default on 24.8.14.39 and 25.3.14.14 (measured).
   */
  exception?: unknown;
  /**
   * Added by the server whenever the statement carries a LIMIT. Not surfaced:
   * nothing reads it.
   */
  rows_before_limit_at_least?: number;
}

/** What the summary header told us, with nulls where it told us nothing usable. */
interface ResponseSummary {
  mutationCount: number;
  elapsedMs: number | null;
}

const NO_SUMMARY: ResponseSummary = { mutationCount: 0, elapsedMs: null };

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

/** A counter the server reports as a string, or 0 when it reported nothing usable. */
function toCount(value: unknown): number {
  const count = Number(value);
  return Number.isFinite(count) ? count : 0;
}

/**
 * The counters a write produces exist only in this header, and every value in it
 * is a STRING. A reverse proxy is free to drop or mangle it, so a missing or
 * unparsable header reads as "the server did not say" rather than failing the
 * statement that already succeeded.
 */
function parseSummary(raw: string | undefined): ResponseSummary {
  const summary = asRecord(parseJson(raw ?? ""));
  if (!summary) return NO_SUMMARY;

  const elapsedNs = Number(summary.elapsed_ns);
  return {
    mutationCount: toCount(summary.written_rows),
    elapsedMs: Number.isFinite(elapsedNs) ? elapsedNs / 1e6 : null,
  };
}

/**
 * The header is authoritative because it is present on every response, including
 * the empty-bodied ones. The envelope's own number is the fallback for a stripped
 * header - it is in seconds where the header is in nanoseconds - and zero is the
 * last resort, since a fabricated duration is worse than an obvious absence.
 */
function executionTimeMs(summary: ResponseSummary, envelope: ClickHouseJsonEnvelope | null): number {
  if (summary.elapsedMs !== null) return summary.elapsedMs;

  const elapsed = envelope?.statistics?.elapsed;
  return typeof elapsed === "number" ? elapsed * 1000 : 0;
}

/**
 * Declared column order and types, or nulls when the envelope described neither.
 * Types are copied verbatim, wrappers included: `Nullable(String)` is what tells
 * the user the column is nullable, and collapsing it would lose that.
 *
 * A name the server declares twice is numbered by the SDK's helper (`b.x`,
 * `b.x (2)`), so every row and type is keyed by a name no other column has.
 */
function describeColumns(envelope: ClickHouseJsonEnvelope): Columns {
  if (!Array.isArray(envelope.meta)) return { fieldNames: null, columnTypes: null };

  const columns = envelope.meta as EnvelopeColumn[];
  const fieldNames = uniqueFieldNames(columns.map((column) => column.name));
  return {
    fieldNames,
    columnTypes: Object.fromEntries(columns.map((column, index) => [fieldNames[index], column.type])),
  };
}

/**
 * ClickHouse's quoted spellings of a non-finite float under `output_format_json_quote_denormals`,
 * and the words Studio hands over for the same values: the grid shows them, and the exports
 * write them back as `inf`, `-inf` and `nan`.
 */
const NON_FINITE_FLOAT: Readonly<Record<string, string>> = { inf: "Infinity", "-inf": "-Infinity", nan: "NaN" };

const FLOAT_TYPE = /^(Float(32|64)|BFloat16)$/;

/**
 * The top-level comma-separated arguments of a type's argument list, quotes and
 * parentheses respected (`Tuple(a Enum8('x,y' = 1), b Float64)`).
 */
function typeArguments(text: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (char === "," && depth === 0) {
      args.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  args.push(text.slice(start).trim());
  return args;
}

/** `Name(args)` as its name and top-level arguments; a type with no argument list has none. */
function splitType(declared: string): { name: string; args: string[] } {
  const text = declared.trim();
  const open = text.indexOf("(");
  if (open <= 0 || !text.endsWith(")")) return { name: text, args: [] };
  return { name: text.slice(0, open).trim(), args: typeArguments(text.slice(open + 1, -1)) };
}

/**
 * `value` with every quoted non-finite float replaced by its word, by the declared type:
 * a scalar `Float32`, `Float64` or `BFloat16`, and the same inside `Nullable`,
 * `LowCardinality`, `Array`, `Tuple` (an array, or an object when its elements are named)
 * and a `Map`'s values. The type decides, never the text, so a `String` holding "inf" stays
 * that string. `Variant`, `Dynamic` and `JSON` declare no element type to go by and are left
 * as sent.
 */
function floatWords(value: unknown, declared: string): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  const { name, args } = splitType(declared);
  if ((name === "Nullable" || name === "LowCardinality") && args.length === 1) return floatWords(value, args[0]);
  if (FLOAT_TYPE.test(name)) {
    return typeof value === "string" && Object.hasOwn(NON_FINITE_FLOAT, value) ? NON_FINITE_FLOAT[value] : value;
  }
  if (name === "Array" && args.length === 1 && Array.isArray(value)) {
    return value.map((element) => floatWords(element, args[0]));
  }
  if (name === "Map" && args.length === 2 && isPlainRecord(value)) {
    return mapValues(value, () => args[1]);
  }
  if (name === "Tuple" && args.length > 0) {
    // `a Float64` in a named tuple, `Float64` in an unnamed one.
    const elements = args.map((arg) => /^([A-Za-z_][A-Za-z0-9_]*)\s+(\S.*)$/.exec(arg));
    if (Array.isArray(value)) {
      return value.map((element, index) =>
        index < args.length ? floatWords(element, elements[index]?.[2] ?? args[index]) : element,
      );
    }
    if (isPlainRecord(value)) {
      const typeOf = new Map(elements.flatMap((match) => (match === null ? [] : [[match[1], match[2]] as const])));
      return mapValues(value, (key) => typeOf.get(key));
    }
  }
  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A copy of `record` with each value read by the type `typeOf` gives its key, or kept when it gives none. */
function mapValues(
  record: Record<string, unknown>,
  typeOf: (key: string) => string | undefined,
): Record<string, unknown> {
  return compactRecord(
    Object.entries(record).map(([key, entry]) => {
      const type = typeOf(key);
      return [key, type === undefined ? entry : floatWords(entry, type)];
    }),
  );
}

/** The columns of a result, as `describeColumns` reads them. */
type Columns = Pick<ClickHouseQueryResult, "fieldNames" | "columnTypes">;

/**
 * The declared type of each column that may hold a float, in the columns' order, or undefined of any other, whose values
 * are handed over as they were parsed: `floatWords` makes a copy of a list or map.
 */
function floatTypes({ fieldNames, columnTypes }: Columns): (string | undefined)[] {
  return (fieldNames ?? []).map((name) => {
    const type = columnTypes !== null && Object.hasOwn(columnTypes, name) ? columnTypes[name] : undefined;
    return typeof type === "string" && type.includes("Float") ? type : undefined;
  });
}

/**
 * One JSONCompact row, an array of values in `meta` order, under columns of these `floatTypes`. A row that is not an array,
 * or whose value count differs from the declared columns, is refused: naming its values would be a guess. A
 * non-finite float is handed over as its word (`floatWords`).
 */
function rowValues(values: unknown, types: readonly (string | undefined)[]): unknown[] {
  if (!Array.isArray(values)) {
    throw new ClickHouseTransportError("ClickHouse answered a row that is not an array of values", 0);
  }
  if (values.length !== types.length) {
    throw new ClickHouseTransportError(
      `ClickHouse answered a row of ${values.length} values for ${types.length} declared columns`,
      0,
    );
  }
  return values.map((value: unknown, index) => {
    const type = types[index];
    return type === undefined ? value : floatWords(value, type);
  });
}

/** The rows of a whole envelope, each an object keyed by the field names. */
function keyedRows(data: unknown, columns: Columns): ClickHouseRow[] {
  if (!Array.isArray(data)) return [];

  const names = columns.fieldNames ?? [];
  const types = floatTypes(columns);
  return data.map((values: unknown) => {
    const row = rowValues(values, types);
    return Object.fromEntries(names.map((name, index) => [name, row[index]]));
  });
}

/**
 * The envelope in `text`, whole or without its rows: every one passes here, so none that tells of a failure is taken for
 * a complete result.
 *
 * @throws {ClickHouseTransportError} The statement's exception where the envelope holds one.
 */
function parseEnvelope(text: string): ClickHouseJsonEnvelope {
  const envelope = asRecord(parseJson(text));
  // The server announced JSONCompact, so a body that is not a JSON object means
  // something between here and it rewrote the response. Normalizing that keeps
  // the seam's promise that every throw is a ClickHouseTransportError.
  if (!envelope) throw new ClickHouseTransportError(UNPARSABLE_JSON, 0);
  if (typeof envelope.exception === "string") throw exceptionError(envelope.exception, UNPARSABLE_JSON);

  return envelope as ClickHouseJsonEnvelope;
}

/** A result that describes no columns: a write, or a format the user chose. */
function untabulated(summary: ResponseSummary, rawText: string | null): ClickHouseQueryResult {
  return {
    rows: [],
    fieldNames: null,
    columnTypes: null,
    executionTimeMs: executionTimeMs(summary, null),
    mutationCount: summary.mutationCount,
    rawText,
  };
}

/**
 * The numeric code, preferring the header because it is a discrete integer the
 * server sets, where the `Code: NN.` prefix has to be scraped out of prose. The
 * fallback matters: a proxy that strips unknown headers would otherwise turn
 * every failure into an unclassifiable one, and the provider branches on the code.
 */
function exceptionCode(header: string | undefined, message: string): number {
  return toCount(INTEGER_HEADER.exec(header ?? "")?.[1] ?? CODE_PREFIX.exec(message)?.[1]);
}

/** The error `exception` tells, by the server's words, or by `unsaid` where there are none, and by `codeHeader` if any. */
function exceptionError(exception: string, unsaid: string, codeHeader?: string): ClickHouseTransportError {
  const message = exception.trim().replace(VERSION_SUFFIX, "").trimEnd();
  return new ClickHouseTransportError(
    message || unsaid,
    exceptionCode(codeHeader, message),
    EXCEPTION_NAME.exec(message)?.[1],
  );
}

/** Whether the status says that the statement failed. */
function isFailure(status: number): boolean {
  return status < 200 || status > 299;
}

/**
 * The status already said this failed, so the body is read only to describe the
 * failure, never to detect it. The body is plain text under an `application/json`
 * content type, or an envelope with the exception in it.
 */
function statementError(response: ClickHouseResponse): ClickHouseTransportError {
  const { text } = response;
  const told = asRecord(parseJson(text))?.exception;
  // Keep only the exception itself when a partial result precedes it, so the reader
  // sees the failure and not the buffered rows that never arrived.
  const exception = typeof told === "string" ? told : text.slice(CODE_ANYWHERE.exec(text)?.index ?? 0);
  return exceptionError(
    exception,
    `ClickHouse request failed with HTTP ${response.status}`,
    response.header(EXCEPTION_CODE_HEADER),
  );
}

/**
 * The exception a statement that had already started streaming reports at the end
 * of its own body.
 *
 * Measured on 26.7.1: once the first block has been written the status line is
 * already committed as 200, so a failure part-way through arrives as `200` with NO
 * exception-code header, a body truncated mid-array, and the real exception fenced
 * in a trailer:
 *
 *     ...
 *     __exception__
 *     <tag>
 *     Code: 395. DB::Exception: boom: ... (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version ...)
 *     286 <tag>
 *     __exception__
 *
 * The fence's own lines end in CR LF there, and in LF alone where something between
 * the server and here rewrote them; both are read. After it the server closes the
 * connection and never ends the body, so a request that answers a body whole fails
 * with the cut instead, and only `ResponseBody`, which has the bytes by then, tells
 * the exception.
 *
 * The fence is keyed on the per-request tag rather than on `__exception__` alone,
 * because `SELECT '__exception__'` is a legal statement whose result would
 * otherwise be read as a failure. The tag is server-generated per request, so
 * result data cannot forge it - which is precisely why the header exists.
 */
function exceptionFences(tag: string | undefined): string[] {
  return tag ? ["\r\n", "\n"].map((lineEnd) => `__exception__${lineEnd}${tag}${lineEnd}`) : [];
}

/** The exception in `trailer`, what follows the fence of `tag` in the body of an answer of `status`. */
function trailerError(status: number, tag: string, trailer: string): ClickHouseTransportError {
  // Drop the closing `<byte count> <tag>\n__exception__` fence when it arrived;
  // a connection cut mid-trailer means it did not. The tag is matched as text, never as a pattern.
  const exception = trailer.replace(new RegExp(`\\n\\d+ ${escapeRegExp(tag)}\\r?\\n__exception__\\s*$`), "");
  return exceptionError(exception, `ClickHouse aborted the response with HTTP ${status}`);
}

/** The fenced exception of an answer read whole, or null where it holds none. */
function midstreamError(response: ClickHouseResponse): ClickHouseTransportError | null {
  const tag = response.header(EXCEPTION_TAG_HEADER);
  for (const fence of exceptionFences(tag)) {
    const start = response.text.indexOf(fence);
    if (start !== -1) return trailerError(response.status, tag!, response.text.slice(start + fence.length));
  }
  return null;
}

/** `text` with every character a regular expression reads as syntax escaped, so a pattern matches it literally. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * One answer read: a failure status throws the statement's error, a body fenced by a mid-stream exception throws that
 * exception, an empty body is a write's success, a body in a format the user chose is handed back as text, and the
 * envelope is read into rows, their declared order and types.
 *
 * @throws {ClickHouseTransportError} For a failure the server reported, or an answer that is not the envelope it
 * announced.
 */
export function readResponse(response: ClickHouseResponse): ClickHouseQueryResult {
  if (isFailure(response.status)) throw statementError(response);
  const summary = parseSummary(response.header(SUMMARY_HEADER));

  // A write answers with no body, and a DDL statement answers with no format header
  // either, so the empty body has to be recognised as success before anything asks
  // what format it was in.
  if (response.text === "") return untabulated(summary, null);

  // Before the format branch: the fence and its tag are format-independent, so a
  // statement carrying its own FORMAT that dies part-way through streaming would
  // otherwise be handed back as a successful short result with the trailer buried in
  // the text - reproduced live as 805000 lost rows reported as success.
  const aborted = midstreamError(response);
  if (aborted) throw aborted;

  // An explicit FORMAT in the user's SQL beats the requested one, and this header
  // reports what the server actually used. Handing the text back beats parsing it,
  // and it beats guessing, which is why nothing about the rows is described alongside it.
  if (response.header(FORMAT_HEADER) !== RESPONSE_FORMAT) return untabulated(summary, response.text);

  const envelope = parseEnvelope(response.text);
  const columns = describeColumns(envelope);
  return {
    rows: keyedRows(envelope.data, columns),
    ...columns,
    executionTimeMs: executionTimeMs(summary, envelope),
    mutationCount: summary.mutationCount,
    rawText: null,
  };
}

/**
 * The rows of `result` positional under its field names, in their declared order: each name is unique, so each value
 * is read back from the one key it was kept under.
 */
export function positionalRows(result: ClickHouseQueryResult): unknown[][] {
  const names = result.fieldNames ?? [];
  return result.rows.map((row) => names.map((name) => row[name]));
}

/**
 * What a member of the name `exception` begins with. A quote inside a value is escaped, so only a member does, and the
 * envelope's own stands after its rows.
 */
const EXCEPTION_MEMBER = '"exception":';

/** That member up to the end of its text or to where it was cut, without the half of an escape. */
const EXCEPTION_MEMBER_TEXT = /^"exception":\s*"[^"\\]*(?:\\(?:u[0-9a-f]{4}|[^u])[^"\\]*)*/i;

/**
 * What a statement that failed at once is told by: `FAILURE_MAX_BYTES` of `answer`'s body, since the exception may repeat
 * a value of many megabytes. They are its first ones where it begins with the exception, those from the exception on
 * where the envelope tells it, and otherwise its last ones, since a half-built result may stand before the exception.
 */
async function failureOf(answer: ClickHouseResponseInParts): Promise<ClickHouseTransportError> {
  let parts: Buffer[] = [];
  let bytes = 0;
  let begins: Buffer | undefined;
  let member: Buffer | undefined;
  const joined = (): Buffer => {
    const held = Buffer.concat(parts);
    const at = held.lastIndexOf(EXCEPTION_MEMBER);
    // One of which less than the bound is held is found again with more of it, since what follows is joined to it.
    if (at !== -1) member = Buffer.from(held.subarray(at, at + FAILURE_MAX_BYTES));
    return held;
  };
  // oxlint-disable-next-line no-await-in-loop -- one part after the other, as the answer gives them.
  for (let part = await answer.read(); part !== null; part = await answer.read()) {
    parts.push(part);
    bytes += part.length;
    // Joined only once it is twice the bound, so rarely.
    if (bytes < 2 * FAILURE_MAX_BYTES) continue;
    const held = joined();
    begins ??= Buffer.from(held.subarray(0, FAILURE_MAX_BYTES));
    parts = [Buffer.from(held.subarray(-FAILURE_MAX_BYTES))];
    bytes = FAILURE_MAX_BYTES;
  }
  const held = joined();
  const first = (begins ?? held).toString("utf8", 0, FAILURE_MAX_BYTES);
  const last = held.toString("utf8", Math.max(0, held.length - FAILURE_MAX_BYTES));
  // Only a whole envelope tells it so: behind half of one the exception stands alone, and the member is a value's.
  const told = last.trimEnd().endsWith("}") ? EXCEPTION_MEMBER_TEXT.exec(member?.toString("utf8") ?? "") : null;
  return statementError({
    status: answer.status,
    header: answer.header,
    text: CODE_PREFIX.test(first) ? first : told === null ? last : `{${told[0]}"}`,
  });
}

const NOTHING = Buffer.alloc(0);

/** Where the bytes at the end of `part` that may be the beginning of `fence` begin, or its length where none are. */
function fenceBeginning(part: Buffer, fence: Buffer): number {
  for (let from = Math.max(0, part.length - fence.length + 1); from < part.length; from += 1) {
    if (fence.compare(part, from, part.length, 0, part.length - from) === 0) return from;
  }
  return part.length;
}

/**
 * The body of an answer whose status says success, as it comes: its bytes up to the exception fence, which throws the
 * exception behind it. The fence may be cut between two parts, so bytes that may begin one wait for the next part.
 */
class ResponseBody {
  /** The bytes read so far. */
  taken = 0;
  private readonly fences: readonly Buffer[];
  private waiting: Buffer = NOTHING;
  /** When the last read was answered, and the longest that the answer then waited for the next one. */
  private readAt: number | undefined;
  private longestWait = 0;

  /** `readsOnly` says that the statement writes nothing, so that `leave` may end it. */
  constructor(
    private readonly answer: ClickHouseResponseInParts,
    readonly readsOnly: boolean,
  ) {
    this.fences = exceptionFences(answer.header(EXCEPTION_TAG_HEADER)).map((fence) => Buffer.from(fence));
  }

  /**
   * The bytes that follow, or null once the body ended.
   *
   * @throws {ClickHouseTransportError} The exception behind a fence, or what ended the request.
   */
  async next(): Promise<Buffer | null> {
    const part = await this.read();
    if (part === null) {
      const rest = this.waiting;
      this.waiting = NOTHING;
      return rest.length === 0 ? null : rest;
    }
    this.taken += part.length;
    const bytes = this.waiting.length === 0 ? part : Buffer.concat([this.waiting, part]);
    for (const fence of this.fences) {
      const at = bytes.indexOf(fence);
      // oxlint-disable-next-line no-await-in-loop -- it throws: nothing follows it.
      if (at !== -1) throw await this.exceptionAfter(bytes.subarray(at + fence.length));
    }
    const end = Math.min(...this.fences.map((fence) => fenceBeginning(bytes, fence)), bytes.length);
    this.waiting = bytes.subarray(end);
    return bytes.subarray(0, end);
  }

  /** The whole body as text, or null where it is longer than `maxBytes`. */
  async whole(maxBytes: number): Promise<string | null> {
    const parts: Buffer[] = [];
    let bytes = 0;
    // oxlint-disable-next-line no-await-in-loop -- one part after the other, as the answer gives them.
    for (let part = await this.next(); part !== null; part = await this.next()) {
      bytes += part.length;
      if (bytes > maxBytes) return null;
      parts.push(part);
    }
    return Buffer.concat(parts).toString("utf8");
  }

  /** Reads to the end and keeps nothing. */
  async skip(): Promise<void> {
    // oxlint-disable-next-line no-await-in-loop -- one part after the other, as the answer gives them.
    while ((await this.next()) !== null);
  }

  /** Ends an answer nobody reads on: lets go of it, or skips to its end where its statement may still write. */
  async leave(): Promise<void> {
    if (this.readsOnly) this.answer.close();
    else await this.skip();
  }

  private async read(): Promise<Buffer | null> {
    if (this.readAt !== undefined) this.longestWait = Math.max(this.longestWait, performance.now() - this.readAt);
    try {
      const part = await this.answer.read();
      this.readAt = performance.now();
      return part;
    } catch (error) {
      if (!(error instanceof ClickHouseCutAnswerError) || this.longestWait < WAIT_WORTH_TELLING_MS) throw error;
      throw new ClickHouseCutAnswerError(
        `${error.message}. Its rows had waited here for ${Math.round(this.longestWait / 1000)} s to be asked for, and ClickHouse ends an answer of which nothing is taken for as long as its http_send_timeout, 30 s by default. Run the statement again and read its rows without such a pause.`,
      );
    }
  }

  /** The exception that begins with `trailer`, read to the end of the body, or to the cut the server ends it with. */
  private async exceptionAfter(trailer: Buffer): Promise<ClickHouseTransportError> {
    const parts = [trailer];
    let bytes = trailer.length;
    try {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other, as the answer gives them.
      for (let part = await this.answer.read(); part !== null; part = await this.answer.read()) {
        if (bytes < FAILURE_MAX_BYTES) parts.push(part);
        bytes += part.length;
      }
    } catch (error) {
      if (!(error instanceof ClickHouseCutAnswerError)) throw error;
    }
    return trailerError(
      this.answer.status,
      this.answer.header(EXCEPTION_TAG_HEADER)!,
      Buffer.concat(parts).toString("utf8"),
    );
  }
}

/**
 * `readResponse` over an answer that comes in parts, for a caller that needs all of it at once: one of more than
 * `maxBytes` fails with `tooLarge`.
 */
export async function readWhole(
  answer: ClickHouseResponseInParts,
  maxBytes: number,
  tooLarge: string,
): Promise<ClickHouseQueryResult> {
  if (isFailure(answer.status)) throw await failureOf(answer);
  const body = new ResponseBody(answer, false);
  const text = await body.whole(maxBytes);
  if (text === null) {
    answer.close();
    throw new ClickHouseBodyLimitError(tooLarge);
  }
  return readResponse({ status: answer.status, header: answer.header, text });
}

/** The rows in `text`, the text of a list of them. */
function parseRows(text: string): unknown {
  const rows = parseJson(text);
  if (rows === null) throw new ClickHouseTransportError(UNPARSABLE_JSON, 0);
  return rows;
}

/** The rows of an envelope that comes in parts, positional under its columns. */
class EnvelopeRows implements ClickHouseComingRows {
  /** The columns, once the envelope came to its rows or ended. */
  columns: Columns = { fieldNames: null, columnTypes: null };
  /** The envelope without its rows, once it ended. */
  envelope: ClickHouseJsonEnvelope | null = null;
  count = 0;

  private readonly list: JsonListReader = jsonListReader("data", parseRows);
  /** The columns' `floatTypes` and the bytes before the rows, once the envelope came to them. */
  private types: readonly (string | undefined)[] | undefined;
  private headBytes = 0;
  /** Whether the row that has not ended is a large one, and whether a batch said so. */
  private large: "no" | "unsaid" | "said" = "no";

  constructor(private readonly body: ResponseBody) {}

  get textPlaces(): ReadonlySet<number> {
    return this.list.textPlaces;
  }

  async read(): Promise<RowBatch> {
    const batch = this.large === "unsaid" ? { rows: [], done: false } : await this.readOn();
    if (this.large !== "unsaid") return batch;
    this.large = "said";
    // Its size is not known before its end, so the most it may take is said.
    return { ...batch, nextRowBytes: ROW_MAX_BYTES };
  }

  /**
   * The next rows as `read` answers them, or none where a large row began: `read` announces that one first, and reads it
   * after that.
   */
  async readOn(): Promise<RowBatch> {
    for (;;) {
      // Outside the `try`: what fails here ended the answer.
      // oxlint-disable-next-line no-await-in-loop -- one part after the other, as the answer gives them.
      const part = await this.body.next();
      try {
        if (part === null) {
          this.end();
          return { rows: [], done: true };
        }
        const rows = this.take(part);
        if (rows.length > 0 || this.large === "unsaid") return { rows, done: false };
      } catch (error) {
        // oxlint-disable-next-line no-await-in-loop -- it throws: nothing follows it.
        await this.body.leave();
        throw error;
      }
    }
  }

  skip(): Promise<void> {
    return this.body.skip();
  }

  leave(): Promise<void> {
    return this.body.leave();
  }

  /** The rows that ended in `part`. */
  private take(part: Buffer): unknown[][] {
    const rows = this.list.take(part);
    if (this.types === undefined) this.begin();
    const { list, types } = this;
    if (types === undefined) {
      if (list.rest > COLUMNS_MAX_BYTES) throw new ClickHouseBodyLimitError(COLUMNS_TOO_LARGE);
      return [];
    }
    if (list.unfinished > ROW_MAX_BYTES || list.rest - this.headBytes > ROW_MAX_BYTES) {
      throw new ClickHouseBodyLimitError(ROW_TOO_LARGE);
    }
    if (rows.length > 0) this.large = "no";
    if (this.large === "no" && list.unfinished >= BATCH_MAX_BYTES) this.large = "unsaid";
    this.count += rows.length;
    return rows.map((values) => rowValues(values, types));
  }

  /** Reads the columns where the envelope came to its rows. */
  private begin(): void {
    const head = this.list.head();
    if (head === null) return;
    this.headBytes = this.list.rest;
    this.describe(parseEnvelope(head));
  }

  private describe(envelope: ClickHouseJsonEnvelope): void {
    this.columns = describeColumns(envelope);
    this.types = floatTypes(this.columns);
  }

  private end(): void {
    // No body at all is a write's success.
    if (this.body.taken === 0) return;
    this.envelope = parseEnvelope(this.list.end() ?? "");
    if (this.types === undefined) this.describe(this.envelope);
  }
}

/**
 * One answer read as its rows are asked for: what `readResponse` answers, with the rows positional, where it ends
 * within `ROW_QUEUE_BYTES` and `ROW_QUEUE_ROWS`, and otherwise the rows that came by then and the reader of the others.
 * `readsOnly` says that its statement writes nothing, so that the answer may be let go of before its end.
 *
 * @throws {ClickHouseTransportError} As `readResponse` does, and for a text or a row past its bound.
 */
export async function readInParts(
  answer: ClickHouseResponseInParts,
  readsOnly: boolean,
): Promise<ClickHousePartsResult> {
  if (isFailure(answer.status)) throw await failureOf(answer);
  const summary = parseSummary(answer.header(SUMMARY_HEADER));
  const body = new ResponseBody(answer, readsOnly);
  if (answer.header(FORMAT_HEADER) !== RESPONSE_FORMAT) {
    const text = await body.whole(OWN_FORMAT_MAX_BYTES);
    if (text === null) {
      await body.leave();
      throw new ClickHouseBodyLimitError(OWN_FORMAT_TOO_LARGE);
    }
    return { ...untabulated(summary, text === "" ? null : text), rows: [], coming: null };
  }
  const coming = new EnvelopeRows(body);
  let rows: (readonly unknown[])[] = [];
  let done = false;
  while (!done && body.taken < ROW_QUEUE_BYTES && rows.length < ROW_QUEUE_ROWS) {
    // oxlint-disable-next-line no-await-in-loop -- one batch after the other, as the answer gives them.
    const batch = await coming.readOn();
    rows = rows.concat(batch.rows);
    done = batch.done;
  }
  return {
    rows,
    ...coming.columns,
    executionTimeMs: executionTimeMs(summary, coming.envelope),
    mutationCount: summary.mutationCount,
    rawText: null,
    coming: done ? null : coming,
  };
}
