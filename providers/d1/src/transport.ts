/**
 * The D1 transport: the only file of the package that knows how Cloudflare's D1 REST API encodes a request and an
 * answer.
 *
 * One statement text, which may hold several statements separated by semicolons, is sent as one
 * `POST /client/v4/accounts/{account_id}/d1/database/{database_id}/raw` with the body `{"sql": "..."}`, under
 * `Authorization: Bearer <token>`. The API answers Cloudflare's envelope, `{success, errors, messages, result}`, its
 * `result` holding one entry per statement, each `{results: {columns, rows}, meta, success}` with the rows as arrays.
 * The shapes are those of Cloudflare's API reference
 * (https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/raw/), and docs/d1.md says what a
 * live database answered.
 *
 * The request is the SDK's text transport (`@libredb/provider-sdk/net`): every socket resolved through the open's
 * egress service, no redirect followed, no proxy variable read, the answer counted as it streams and refused past its
 * bound, and the server's certificate verified against the runtime's trust store.
 */
import { providerError, type ProviderErrorKind } from "@libredb/provider-sdk/errors";
import {
  createTextTransport,
  describeFetchFailure,
  endpointUrl,
  type HttpOrigin,
  httpOrigin,
  type LookupSource,
  networkFailureKind,
  type TextTransport,
  type TransportFailureDetail,
  type TransportFailureKind,
  type TransportFailures,
} from "@libredb/provider-sdk/net";
import { ANSWER_MAX_PARTS, refusesParse } from "./answer";
import type { D1Connection } from "./connection";

/** Where the API is served: Cloudflare's own origin, or a stand-in a test names. */
export interface D1Origin {
  readonly scheme: "http" | "https";
  readonly host: string;
  readonly port: number;
}

export const CLOUDFLARE_API: D1Origin = Object.freeze({ scheme: "https", host: "api.cloudflare.com", port: 443 });

/**
 * The most bytes one answer may hold, as many as a page of Studio shows; the read stops at the first chunk past it.
 * Cloudflare's own bound is 50 MB. Read whole, 64 MiB of long texts take 250 to 350 MiB on Node.js, and these half of it.
 */
export const ANSWER_MAX_BYTES = 32 * 1024 * 1024;

/** The most characters of Cloudflare's own words an error repeats. */
export const ERROR_MAX_CHARACTERS = 2_000;

/** One request at a time per session: the console sends one statement text and waits for it. */
const MAX_SOCKETS = 2;

const PROBE = "SELECT 1";

/** One statement's outcome, as the API states it. */
export interface D1StatementResult {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  /** Rows the statement changed, `meta.changes`; 0 where the API states none. */
  readonly changes: number;
  /** The database's size in bytes after the statement, `meta.size_after`, or undefined where the API states none. */
  readonly sizeAfter: number | undefined;
}

/** Cloudflare's code for a credential it does not accept on the account the path names. */
const AUTHENTICATION_ERROR = 10000;

/**
 * A request that brought no result, before it is raised as the provider error Studio reads: `mayHaveRun` is false where
 * D1 cannot have run the statement, or undid it, and true where nothing says so.
 */
class D1Failure extends Error {
  override readonly name = "D1Failure";
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    readonly mayHaveRun: boolean,
  ) {
    super(message);
  }
}

export const MAY_HAVE_RUN =
  "If the request reached Cloudflare, D1 may have run the statement: check before you run it again.";

const failed = (message: string) => `The request to Cloudflare's D1 API failed: ${message}`;

/**
 * The SDK request's failures: a host not found or a refused connection sent nothing, and any other failure may have,
 * a TLS one too, since a TLS stream can break after the server read the request.
 */
function d1Failures(originUrl: string): TransportFailures {
  return {
    refusal: (message) => new D1Failure("config", message, false),
    failure: (kind: TransportFailureKind, message: string, detail?: TransportFailureDetail) => {
      switch (kind) {
        case "timeout":
          return new D1Failure("timeout", failed(message), true);
        case "aborted":
          return new D1Failure("cancelled", failed(message), true);
        case "too-large":
          return new D1Failure("database", failed(message), true);
        default: {
          const { cause } = detail ?? {};
          const never = ["refused", "not-found"].includes(networkFailureKind(cause) ?? "");
          const said = cause === undefined ? message : describeFetchFailure(cause, originUrl);
          return new D1Failure("connection", failed(said), !never);
        }
      }
    },
    unreachable: (endpoint, waitedMs) =>
      new D1Failure("connection", failed(`${endpoint} could not be reached within ${waitedMs}ms`), false),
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

const cut = (text: string) => (text.length > ERROR_MAX_CHARACTERS ? `${text.slice(0, ERROR_MAX_CHARACTERS)}...` : text);

/** The envelope's errors: their messages as one text, and their codes; none where it holds none. */
function envelopeErrors(envelope: Envelope | undefined): { readonly text: string; readonly codes: readonly number[] } {
  const errors = Array.isArray(envelope?.errors) ? envelope.errors.filter(isObject) : [];
  const codes = errors.map((error) => error.code).filter((code): code is number => typeof code === "number");
  const messages = errors.map((error) => error.message).filter((message) => typeof message === "string");
  return { text: cut(messages.filter((message) => message !== "").join("; ")), codes };
}

const NOT_AN_ANSWER = "Cloudflare's D1 API answered something that is not its JSON envelope, so no result was read.";

const notAnAnswer = () => new D1Failure("database", NOT_AN_ANSWER, true);

const TOO_MANY_PARTS = `D1's answer holds more than ${ANSWER_MAX_PARTS.toLocaleString("en-US")} cells and rows, each byte of a BLOB counted as one, so it was not read: add a LIMIT, name fewer columns, or read a large BLOB in parts with substr.`;

/**
 * The answer's envelope, or undefined where its text is no JSON object. A number past 2^53 stays the number the API
 * wrote: D1 has rounded it before, so its digits are not the stored value's and are never handed on as exact text.
 */
function parseEnvelope(text: string): Envelope | undefined {
  const refused = refusesParse(text);
  if (refused === "parts") throw new D1Failure("database", TOO_MANY_PARTS, true);
  if (refused === "depth") return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The failure of an answer that is not a success, chosen by its status and the codes its envelope states. */
function answerFailure(status: number, envelope: Envelope | undefined): D1Failure {
  const { text, codes } = envelopeErrors(envelope);
  const said = text === "" ? `HTTP ${status}` : `${text} (HTTP ${status})`;
  if (status === 401 || codes.includes(AUTHENTICATION_ERROR)) {
    return new D1Failure(
      "authentication",
      `Cloudflare refused the API token for this account: ${said}. Check the token, its D1 permission and the Account ID.`,
      false,
    );
  }
  if (status === 403) {
    return new D1Failure("permission", `The API token lacks a permission this request needs: ${said}`, false);
  }
  if (status === 404) {
    return new D1Failure("config", `Cloudflare found no such D1 database: ${said}. Check both IDs.`, false);
  }
  if (status >= 400 && status < 500 && status !== 429 && text !== "") return new D1Failure("query", text, false);
  return new D1Failure("database", `Cloudflare's D1 API answered ${said}`, status !== 429);
}

/** One entry of the envelope's `result` array, read as a statement's outcome. */
function statementResult(entry: unknown): D1StatementResult {
  if (!isObject(entry)) throw notAnAnswer();
  if (entry.success === false) {
    const said = typeof entry.error === "string" && entry.error !== "" ? cut(entry.error) : "D1 gave no reason";
    throw new D1Failure("query", `D1 reports that a statement failed: ${said}.`, true);
  }
  const { columns, rows } = isObject(entry.results) ? entry.results : {};
  if (!Array.isArray(columns) || !Array.isArray(rows)) throw notAnAnswer();
  if (!columns.every((column) => typeof column === "string")) throw notAnAnswer();
  if (!rows.every((row) => Array.isArray(row) && row.length === columns.length)) throw notAnAnswer();
  const meta = isObject(entry.meta) ? entry.meta : {};
  return {
    columns,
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

  /**
   * Runs the user's text and answers one result per statement it holds, in order. An error says that D1 may have run
   * the text wherever it may have.
   */
  async execute(sql: string, signal: AbortSignal): Promise<D1StatementResult[]> {
    return this.raised(sql, signal, (failure) =>
      failure.mayHaveRun ? `${failure.message.replace(/[.\s]+$/, "")}. ${MAY_HAVE_RUN}` : failure.message,
    );
  }

  /** Proves the account, the database and the token with a `SELECT 1`, and answers its outcome. */
  async probe(signal: AbortSignal): Promise<D1StatementResult> {
    const [result] = await this.raised(PROBE, signal, (failure) => failure.message);
    if (result === undefined) throw providerError("database", { message: NOT_AN_ANSWER });
    return result;
  }

  close(): void {
    this.http.close();
  }

  /** `raw`, its failure raised as the provider error of the failure's kind under the words `worded` gives it. */
  private async raised(
    sql: string,
    signal: AbortSignal,
    worded: (failure: D1Failure) => string,
  ): Promise<D1StatementResult[]> {
    try {
      return await this.raw(sql, signal);
    } catch (error) {
      throw error instanceof D1Failure ? providerError(error.kind, { message: worded(error) }) : error;
    }
  }

  private async raw(sql: string, signal: AbortSignal): Promise<D1StatementResult[]> {
    const answer = await this.http.request({
      method: "POST",
      url: this.url,
      body: JSON.stringify({ sql }),
      signal,
      maxResponseBytes: ANSWER_MAX_BYTES,
    });
    const envelope = parseEnvelope(answer.text);
    if (answer.status < 200 || answer.status >= 300 || envelope?.success === false) {
      throw answerFailure(answer.status, envelope);
    }
    if (envelope === undefined || !Array.isArray(envelope.result)) throw notAnAnswer();
    return envelope.result.map(statementResult);
  }
}
