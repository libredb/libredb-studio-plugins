/**
 * The D1 transport: the only file of the package that knows how Cloudflare's D1 REST API encodes a request and an
 * answer.
 *
 * One statement text, which may hold several statements separated by semicolons, is sent as one
 * `POST /client/v4/accounts/{account_id}/d1/database/{database_id}/raw` with the body `{"sql": "..."}`, under
 * `Authorization: Bearer <token>`. The API answers Cloudflare's envelope, `{success, errors, messages, result}`, its
 * `result` holding one entry per statement, each `{results: {columns, rows}, meta, success}` with the rows as arrays.
 * The shapes are those of Cloudflare's API reference
 * (https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/raw/); no answer has been measured
 * on a live account yet, which docs/d1.md says.
 *
 * The request is the SDK's text transport (`@libredb/provider-sdk/net`): every socket resolved through the open's
 * egress service, no redirect followed, no proxy variable read, the answer counted as it streams and refused past its
 * bound, and the server's certificate verified against the runtime's trust store.
 */
import { providerError } from "@libredb/provider-sdk/errors";
import {
  createTextTransport,
  describeFetchFailure,
  endpointUrl,
  type HttpOrigin,
  httpOrigin,
  type LookupSource,
  type TextTransport,
  type TransportFailureDetail,
  type TransportFailureKind,
  type TransportFailures,
} from "@libredb/provider-sdk/net";
import { quoteUnsafeIntegers } from "@libredb/provider-sdk/values";
import type { D1Connection } from "./connection";

/** Where the API is served: Cloudflare's own origin, or a stand-in a test names. */
export interface D1Origin {
  readonly scheme: "http" | "https";
  readonly host: string;
  readonly port: number;
}

export const CLOUDFLARE_API: D1Origin = Object.freeze({ scheme: "https", host: "api.cloudflare.com", port: 443 });

/** The most bytes one answer may hold; the read stops at the first chunk past it. */
const ANSWER_MAX_BYTES = 64 * 1024 * 1024;

/** One request at a time per session: the console sends one statement text and waits for it. */
const MAX_SOCKETS = 2;

/** One statement's outcome, as the API states it. */
export interface D1StatementResult {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  /** Rows the statement changed, `meta.changes`; 0 where the API states none. */
  readonly changes: number;
  /** The database's size in bytes after the statement, `meta.size_after`, or undefined where the API states none. */
  readonly sizeAfter: number | undefined;
}

/**
 * Cloudflare's API error codes that mean the credential itself was refused, answered with 400 or 403 as well as 401:
 * 10000 "Authentication error" and 9109 "Invalid access token", from the API's own answers to a bad token.
 */
const CREDENTIAL_REFUSED_CODES: readonly number[] = [10000, 9109];

const failed = (message: string) => `The request to Cloudflare's D1 API failed: ${message}`;

/** The SDK request's failures, each built as the provider error Studio reads. */
function d1Failures(originUrl: string): TransportFailures {
  return {
    refusal: (message) => providerError("config", { message }),
    failure: (kind: TransportFailureKind, message: string, detail?: TransportFailureDetail) => {
      if (kind === "timeout") return providerError("timeout", { message: failed(message) });
      if (kind === "too-large") return providerError("database", { message: failed(message) });
      if ((kind === "tls" || kind === "network") && detail?.cause !== undefined) {
        return providerError("connection", { message: failed(describeFetchFailure(detail.cause, originUrl)) });
      }
      return providerError("connection", { message: failed(message) });
    },
    unreachable: (endpoint, waitedMs) =>
      providerError("connection", { message: failed(`${endpoint} could not be reached within ${waitedMs}ms`) }),
  };
}

interface Envelope {
  readonly success?: unknown;
  readonly errors?: unknown;
  readonly result?: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The envelope's errors, as `[code] message` lines and their codes; none where it holds none. */
function envelopeErrors(envelope: Envelope | undefined): { readonly text: string; readonly codes: readonly number[] } {
  const errors = Array.isArray(envelope?.errors) ? envelope.errors.filter(isObject) : [];
  const codes = errors.map((error) => error.code).filter((code): code is number => typeof code === "number");
  const text = errors
    .map((error) => (typeof error.message === "string" ? error.message : undefined))
    .filter((message): message is string => message !== undefined && message !== "")
    .join("; ");
  return { text, codes };
}

function parseEnvelope(text: string): Envelope | undefined {
  try {
    const parsed: unknown = JSON.parse(quoteUnsafeIntegers(text));
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The provider error of an answer that is not a success, chosen by its status and the codes its envelope states. */
function answerError(status: number, envelope: Envelope | undefined): Error {
  const { text, codes } = envelopeErrors(envelope);
  const said = text === "" ? `HTTP ${status}` : `${text} (HTTP ${status})`;
  if (status === 401 || codes.some((code) => CREDENTIAL_REFUSED_CODES.includes(code))) {
    return providerError("authentication", { message: `Cloudflare refused the API token: ${said}` });
  }
  if (status === 403) {
    return providerError("permission", { message: `The API token lacks a permission this request needs: ${said}` });
  }
  if (status === 404) {
    return providerError("config", { message: `Cloudflare found no such D1 database on the account: ${said}` });
  }
  if (status >= 400 && status < 500 && status !== 429 && text !== "") {
    return providerError("query", { message: text });
  }
  return providerError("database", { message: `Cloudflare's D1 API answered ${said}` });
}

const NOT_AN_ANSWER = "Cloudflare's D1 API answered something that is not its JSON envelope, so no result was read.";

/** One entry of the envelope's `result` array, read as a statement's outcome. */
function statementResult(entry: unknown): D1StatementResult {
  if (!isObject(entry)) throw providerError("database", { message: NOT_AN_ANSWER });
  const results = isObject(entry.results) ? entry.results : {};
  const columns = Array.isArray(results.columns) ? results.columns : [];
  const rows = Array.isArray(results.rows) ? results.rows : [];
  if (!columns.every((column) => typeof column === "string") || !rows.every((row) => Array.isArray(row))) {
    throw providerError("database", { message: NOT_AN_ANSWER });
  }
  const meta = isObject(entry.meta) ? entry.meta : {};
  return {
    columns: columns as string[],
    rows: rows as unknown[][],
    changes: typeof meta.changes === "number" ? meta.changes : 0,
    sizeAfter: typeof meta.size_after === "number" ? meta.size_after : undefined,
  };
}

/** One session's transport over the D1 REST API. */
export class D1Transport {
  private readonly http: TextTransport;
  private readonly url: string;

  /** Builds the session's request; the constructor opens nothing. */
  constructor(origin: D1Origin, connection: D1Connection, lookup: LookupSource) {
    const refusal = (message: string) => providerError("config", { message });
    const checked: HttpOrigin = httpOrigin(origin.scheme, origin.host, origin.port, refusal);
    this.url = endpointUrl(
      checked,
      `/client/v4/accounts/${connection.accountId}/d1/database/${connection.databaseId}/raw`,
      refusal,
    );
    this.http = createTextTransport({
      origin: checked,
      tls: origin.scheme === "https" ? { rejectUnauthorized: true, identity: origin.host } : null,
      maxSockets: MAX_SOCKETS,
      headers: { authorization: `Bearer ${connection.token}` },
      lookup,
      reportsUnreachable: true,
      failures: d1Failures(`${origin.scheme}://${origin.host}:${origin.port}`),
    });
  }

  /** Sends `sql` and answers one result per statement it holds, in order. */
  async raw(sql: string, signal: AbortSignal): Promise<D1StatementResult[]> {
    const answer = await this.http.request({
      method: "POST",
      url: this.url,
      body: JSON.stringify({ sql }),
      signal,
      maxResponseBytes: ANSWER_MAX_BYTES,
    });
    const envelope = parseEnvelope(answer.text);
    if (answer.status < 200 || answer.status >= 300 || envelope?.success === false) {
      throw answerError(answer.status, envelope);
    }
    if (envelope === undefined || !Array.isArray(envelope.result)) {
      throw providerError("database", { message: NOT_AN_ANSWER });
    }
    return envelope.result.map(statementResult);
  }

  close(): void {
    this.http.close();
  }
}
