/**
 * BigQuery REST v2 over the SDK's text transport (`createTextTransport`). The only file that knows the wire envelope,
 * but for where its rows stand (./envelope.ts).
 *
 * A statement's result is read page by page as its rows are asked for (`read`, each page an `AnswerPage`). What the
 * package reads for itself, the catalog, the panels and a dry run, is read whole and bounded (`query`).
 *
 * Every socket, to the API, to an emulator or to a credential endpoint, dials through the lookup the call's socket
 * egress service answers (./egress.ts), and a call without the service is refused by name before any transport is
 * built. Every failure of a transport is born as the package's class through BIGQUERY_FAILURES.
 *
 * A copy of the legacy provider's transport (src/lib/db/providers/sql/bigquery/transport.ts at 99045ca7a), its lanes,
 * its job cancel and its decoded values unchanged: the legacy dialled through Studio's node transport under the egress
 * decision the provider was built with, and read BIGQUERY_EMULATOR_HOST from process.env by default; this dials through
 * the SDK's transport, built by the factory it is given, under the call's egress service, and reads the emulator's host
 * from the open's environment snapshot.
 */

import { compactRecord, jsonSize } from "@libredb/provider-sdk/values";
import { PAGE_MAX_BYTES, type RowBatch, type SocketEgress } from "@libredb/provider-sdk/calls";
import {
  createTextTransport,
  type HttpOrigin,
  httpOrigin,
  type LookupSource,
  type TextResponse,
  type TextTransportOptions,
  type TextTransportWithParts,
} from "@libredb/provider-sdk/net";
import { AnswerPage, NO_ANSWER } from "./answer-page";
import { type BigQueryCredentials, bigQueryTokenSourceDeps, projectIdRefusal } from "./credential-policy";
import { egressLookup, requireEgress } from "./egress";
import { AnswerTooLargeError, ConnectionError, DatabaseConfigError } from "./errors";
import { googleCredentialSecrets, quotaProjectHeaders } from "./google-credentials";
import { createGoogleTokenSource, type GoogleAuthLane } from "./google-token-source";
import type { AuthEnv } from "./server-identity-gate";
import { secretForms, serverText } from "./server-text";
import { BIGQUERY_FAILURES, BigQueryTransportFailure } from "./transport-failures";

const API_HOST = "bigquery.googleapis.com";
const MIB = 1024 * 1024;
/**
 * The most of one answer that is read whole. Google limits an answer to 10 MB, but for one row that is larger, and none of
 * the catalog or of the panels is: BigQuery takes no statement of more than 1 MB, and no table of more than 10,000 columns.
 */
const WHOLE_BYTES = PAGE_MAX_BYTES;
/** The most values of such an answer: a page of 10,000 columns of the catalog holds 120,000. */
const WHOLE_PARTS = 1_000_000;
const WHOLE_DEPTH = 1_000;
const WHOLE_TOO_MANY = `BigQuery's answer holds more than ${WHOLE_PARTS.toLocaleString("en-US")} values, the most that is read whole.`;
/** The most of a refusal's answer that is read; its message alone is shown. */
const REFUSAL_BYTES = MIB;
const PAGE_ROWS = 10_000;
/** What a page after the first should weigh, and the most rows it is asked for. */
const PAGE_BYTES = 4 * MIB;
const LATER_PAGE_ROWS = 100_000;
const NO_JOB = "BigQuery named no job for the result, so the rows after its first page cannot be read.";
/** A result of one page and at most this many bytes is answered whole. */
const SMALL_RESULT_BYTES = MIB;
/** The most characters shown of an error message; a syntax error may quote a part of the statement. */
const MESSAGE_CHARACTERS = 2_000;

export interface BigQueryField {
  readonly name: string;
  readonly type: string;
  readonly mode?: "NULLABLE" | "REQUIRED" | "REPEATED";
  readonly fields?: readonly BigQueryField[];
}

export interface BigQueryQueryOptions {
  readonly dryRun?: boolean;
  readonly jobTimeoutMs: number;
  readonly maxRows: number;
  readonly defaultDataset?: string;
  /** Where the job runs. Absent, BigQuery infers it from the referenced tables and falls back to US. */
  readonly location?: string;
  readonly signal: AbortSignal;
}

/** What a job read and billed. */
export interface BigQueryBilling {
  readonly totalBytesProcessed: number | null;
  readonly totalBytesBilled: number | null;
  readonly cacheHit: boolean;
}

export interface BigQueryQueryResult extends BigQueryBilling {
  readonly fields: readonly BigQueryField[];
  readonly rows: Record<string, unknown>[];
  readonly affectedRows: number | null;
  readonly executionTimeMs: number;
}

export interface BigQueryReadOptions extends Pick<
  BigQueryQueryOptions,
  "jobTimeoutMs" | "defaultDataset" | "location"
> {
  /** The signal of the statement, its first page included, and of each request for a page after it. */
  readonly within: () => AbortSignal;
}

/** The result of a job that is complete, its rows still to be read. */
export interface BigQueryRead {
  readonly fields: readonly BigQueryField[];
  readonly affectedRows: number | null;
  /** The number of the result's rows, null where BigQuery said none. */
  readonly totalRows: number | null;
  readonly executionTimeMs: number;
  /** Whether all of the result came and is small, so that its rows can be made at once. */
  readonly isSmall: boolean;
  /** What the job read and billed, as far as the pages read so far said it. */
  billing(): BigQueryBilling;
  /** The rows that follow, a value for each field, as `RowReader.read` answers them. */
  read(): Promise<RowBatch>;
  /** Lets go of the rows and of a request for more. */
  close(): void;
}

export interface BigQueryTableRef {
  readonly id: string;
  readonly type: string;
}

export interface BigQueryDatasetRef {
  readonly id: string;
  /** The emulator lists none. */
  readonly location?: string;
}

export interface BigQueryTable {
  readonly fields: readonly BigQueryField[];
}

export class BigQueryApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string | null,
    message: string,
  ) {
    super(message);
    this.name = "BigQueryApiError";
  }
}

/** Which endpoint a transport serves: the BigQuery API (or its emulator), or one of the credential endpoints. */
export type BigQueryLane = "api" | GoogleAuthLane;

/** How every transport of a connection is built: the SDK's createTextTransport in production. */
export type BigQueryTransportFactory = (options: TextTransportOptions, lane: BigQueryLane) => TextTransportWithParts;

export interface BigQueryTransport {
  /** Runs a read of the package's own and answers it whole. */
  query(sql: string, options: BigQueryQueryOptions): Promise<BigQueryQueryResult>;
  /** Runs a statement and answers once its job is complete and its first page came. */
  read(sql: string, options: BigQueryReadOptions): Promise<BigQueryRead>;
  listDatasets(signal: AbortSignal): Promise<BigQueryDatasetRef[]>;
  listTables(dataset: string, signal: AbortSignal): Promise<BigQueryTableRef[]>;
  getTable(dataset: string, table: string, signal: AbortSignal): Promise<BigQueryTable>;
  close(): void;
}

type Wire = Record<string, unknown>;

/** `v` of a wire cell, undefined for anything that is not one. */
const cellValue = (cell: unknown): unknown => (cell as { v?: unknown } | null | undefined)?.v;

/** A wire `fields` list, or undefined when the answer carries none (or something that is not a list). */
function fieldsOf(holder: unknown): BigQueryField[] | undefined {
  const fields = (holder as { fields?: unknown } | null | undefined)?.fields;
  return Array.isArray(fields) ? (fields as BigQueryField[]) : undefined;
}

function num(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** One cell as JS. INT64/NUMERIC stay strings so precision survives the grid. A malformed cell decodes to null. */
export function decodeCell(field: BigQueryField, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (field.mode === "REPEATED") {
    if (!Array.isArray(value)) return null;
    const one: BigQueryField = { ...field, mode: "NULLABLE" };
    return value.map((item) => decodeCell(one, cellValue(item)));
  }
  switch (field.type) {
    case "RECORD":
    case "STRUCT": {
      const cells = (value as { f?: unknown }).f;
      if (!Array.isArray(cells)) return null;
      return compactRecord(
        (fieldsOf(field) ?? []).map((sub, i) => [sub.name, decodeCell(sub, cellValue(cells[i]))] as const),
      );
    }
    case "FLOAT":
    case "FLOAT64":
      return Number(value);
    case "BOOLEAN":
    case "BOOL":
      return value === "true";
    case "TIMESTAMP": {
      // ponytail: microseconds truncated to milliseconds; keep the raw string if sub-ms matters.
      const ms = /^-?\d+$/.test(String(value)) ? Number(BigInt(String(value)) / BigInt(1000)) : Number.NaN;
      // Beyond ±8.64e15 ms a Date is invalid and toISOString throws.
      return Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
    }
    default:
      return value;
  }
}

/** A wire list of objects; entries that are not objects come back as undefined for the caller to skip. */
function listed(value: unknown): (Wire | undefined)[] {
  return Array.isArray(value)
    ? value.map((item) => (item && typeof item === "object" ? (item as Wire) : undefined))
    : [];
}

function decodeRows(fields: readonly BigQueryField[], rows: unknown): Record<string, unknown>[] {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    const cells = (row as { f?: unknown } | null | undefined)?.f;
    return compactRecord(
      fields.map(
        (field, i) => [field.name, decodeCell(field, Array.isArray(cells) ? cellValue(cells[i]) : undefined)] as const,
      ),
    );
  });
}

/** One wire row as its values, in the order of `fields`. */
function rowValues(fields: readonly BigQueryField[], row: unknown): unknown[] {
  const cells = (row as { f?: unknown } | null | undefined)?.f;
  return fields.map((field, i) => decodeCell(field, Array.isArray(cells) ? cellValue(cells[i]) : undefined));
}

/** The object of the JSON `text`. */
function objectOf(text: string | null): Wire {
  let value: unknown;
  try {
    value = JSON.parse(text ?? "");
  } catch {
    throw new ConnectionError(NO_ANSWER);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConnectionError(NO_ANSWER);
  return value as Wire;
}

/** The job an answer names, undefined where it names none. */
function jobOf(answer: Wire): { jobId: string; location?: string } | undefined {
  const ref = answer.jobReference as { jobId?: unknown; location?: unknown } | undefined;
  if (typeof ref?.jobId !== "string") return undefined;
  return { jobId: ref.jobId, ...(typeof ref.location === "string" ? { location: ref.location } : {}) };
}

/** The token of the page after `answer`, undefined at the last one: only one that is not empty names a page. */
const tokenOf = (answer: Wire): string | undefined =>
  typeof answer.pageToken === "string" && answer.pageToken !== "" ? answer.pageToken : undefined;

/** What `first` says of a job, and `page`, which was asked for later, where it does not. */
const billingOf = (first: Wire | BigQueryBilling, page: Wire): BigQueryBilling => ({
  totalBytesProcessed: num(first.totalBytesProcessed ?? page.totalBytesProcessed),
  totalBytesBilled: num(first.totalBytesBilled ?? page.totalBytesBilled),
  cacheHit: (first.cacheHit ?? page.cacheHit) === true,
});

const emulatorHost = (env: AuthEnv) => env.BIGQUERY_EMULATOR_HOST?.trim() || null;

/** A host or port of BIGQUERY_EMULATOR_HOST the SDK's rules refuse, in the SDK's sentence. */
const emulatorRefusal = (message: string) => new DatabaseConfigError(message);

/**
 * Env only, never a connection field: a user must not point a connection's token at another host.
 *
 * @throws {DatabaseConfigError} When BIGQUERY_EMULATOR_HOST names a host or a port the SDK's rules refuse.
 */
export function apiOrigin(env: AuthEnv): HttpOrigin {
  const emulator = emulatorHost(env);
  if (!emulator) return { scheme: "https", host: API_HOST, port: 443 };
  const url = new URL(emulator.includes("://") ? emulator : `http://${emulator}`);
  const scheme = url.protocol === "https:" ? "https" : "http";
  return httpOrigin(scheme, url.hostname, url.port ? url.port : scheme === "https" ? 443 : 80, emulatorRefusal);
}

/**
 * BigQuery's transport for one connection. `socketEgress` is the call's egress service, which every socket of every
 * lane but the metadata server's dials through; `metadataEgress` is the open's metadata egress service, which the
 * metadata server's lane dials through, or undefined where the open holds none, and the metadata step is then refused
 * by name; `env` is the open's environment snapshot, read for `BIGQUERY_EMULATOR_HOST`; `createTransport` builds every
 * lane, the API's and the token source's.
 *
 * @throws {DatabaseConfigError} When the project id is not one, or the call carries no egress service, before any
 * transport is built.
 */
export function createBigQueryTransport(
  project: string,
  creds: BigQueryCredentials,
  socketEgress: SocketEgress | undefined,
  metadataEgress: SocketEgress | undefined,
  env: AuthEnv,
  createTransport: BigQueryTransportFactory = createTextTransport,
): BigQueryTransport {
  if (projectIdRefusal(project) !== null) {
    throw new DatabaseConfigError("BigQuery project id is not a valid project id");
  }
  const egress = requireEgress(socketEgress);
  const lookup: LookupSource = (host) => egressLookup(egress, host);
  const metadataLookup: LookupSource | null =
    metadataEgress === undefined ? null : (host) => egressLookup(metadataEgress, host);
  const tls = (identity: string) => ({ rejectUnauthorized: true, identity });
  const api = apiOrigin(env);
  // The emulator checks no credential, so none is minted and none leaves the process. The token source builds its
  // auth lane on the first refresh, and a pasted access token builds none.
  const tokens = emulatorHost(env)
    ? null
    : createGoogleTokenSource(creds, bigQueryTokenSourceDeps(lookup, metadataLookup, createTransport));
  // An authorized user's quota project bills the API calls; the token requests never carry it.
  const quota = quotaProjectHeaders(creds);
  const base = `${new URL(`${api.scheme}://${api.host}:${api.port}`).origin}/bigquery/v2/projects/${encodeURIComponent(project)}`;

  // The text transport owns Authorization as a connection header, so each token gets its own transport.
  // A replaced one closes once its in-flight requests finish, since close() aborts them.
  type Lane = { readonly token: string | null; readonly node: TextTransportWithParts; inFlight: number };
  const lanes = new Set<Lane>();
  let current: Lane | null = null;
  let closed = false;
  const closedError = () => new BigQueryTransportFailure("aborted", "The BigQuery connection is closed");
  const cancelledError = () => new BigQueryTransportFailure("aborted", "The statement was cancelled");
  // A bearer is null only under the emulator, which is sent no credential and no quota project.
  const laneTransport = (bearer: string | null) =>
    createTransport(
      {
        origin: api,
        tls: api.scheme === "https" ? tls(api.host) : null,
        maxSockets: 8,
        lookup,
        failures: BIGQUERY_FAILURES,
        headers: bearer === null ? {} : { ...quota, authorization: `Bearer ${bearer}` },
      },
      "api",
    );
  /** The API's own message, checked for the credential and for the bearer the request carried, then cut. */
  const shownMessage = (message: string, bearer: string | null) => {
    const secrets = [...googleCredentialSecrets(creds), ...(bearer === null ? [] : [bearer])];
    return serverText(message, secretForms(secrets))
      .slice(0, MESSAGE_CHARACTERS)
      .replace(/[\ud800-\udbff]$/, "");
  };
  const retire = (lane: Lane) => {
    if (lane !== current && lane.inFlight === 0) {
      lane.node.close();
      lanes.delete(lane);
    }
  };
  async function lane(signal: AbortSignal): Promise<Lane> {
    // Checked before asking: a closed token source answers with its own sentence, or a pasted token as is.
    if (closed) throw closedError();
    const bearer = tokens === null ? null : await tokens.token(signal);
    // Checked after the await too: close() may land while the token is on its way.
    if (closed) throw closedError();
    if (current?.token !== bearer) {
      const previous = current;
      current = { token: bearer, node: laneTransport(bearer), inFlight: 0 };
      lanes.add(current);
      if (previous) retire(previous);
    }
    return current;
  }

  const requestOf = (method: "GET" | "POST", path: string, signal: AbortSignal, body?: Wire) => ({
    method,
    url: `${base}${path}`,
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal,
  });
  const send = (node: TextTransportWithParts, ...request: Parameters<typeof requestOf>) =>
    node.request({ ...requestOf(...request), maxResponseBytes: WHOLE_BYTES });

  /** The failure an answer of `status` with the body `text` is, to a request that carried `bearer`. */
  function refusalOf(status: number, text: string, bearer: string | null): BigQueryApiError {
    let parsed: Wire = {};
    try {
      parsed = objectOf(text);
    } catch {
      // Non-JSON (proxy page): reported by status.
    }
    const error = (parsed.error ?? {}) as { message?: unknown; errors?: unknown };
    const reason = Array.isArray(error.errors) ? (error.errors[0] as { reason?: unknown } | null)?.reason : undefined;
    return new BigQueryApiError(
      status,
      typeof reason === "string" ? reason : null,
      typeof error.message === "string" ? shownMessage(error.message, bearer) : `BigQuery answered HTTP ${status}`,
    );
  }

  /**
   * One answer read whole. `ran`, when given, records the bearer of the lane the call ran on, for a later cancel of its
   * job.
   */
  async function call(
    method: "GET" | "POST",
    path: string,
    signal: AbortSignal,
    body?: Wire,
    ran?: { bearer: string | null },
  ): Promise<Wire> {
    const held = await lane(signal);
    if (ran) ran.bearer = held.token;
    held.inFlight += 1;
    let response: TextResponse;
    try {
      response = await send(held.node, method, path, signal, body);
    } finally {
      held.inFlight -= 1;
      retire(held);
    }
    if (response.status >= 400) throw refusalOf(response.status, response.text, held.token);
    const { over } = jsonSize(response.text, { parts: WHOLE_PARTS, depth: WHOLE_DEPTH });
    if (over !== undefined) throw new AnswerTooLargeError(WHOLE_TOO_MANY);
    let parsed: Wire = {};
    try {
      const value: unknown = JSON.parse(response.text);
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Wire;
    } catch {
      // Non-JSON: read as an answer that says nothing.
    }
    return parsed;
  }

  /** Where a jobs.query goes. Google indents an answer where it is not told otherwise, to three times the size. */
  const queries = "/queries?prettyPrint=false";

  /** The body of a jobs.query of `sql` that answers at most `maxResults` rows with its first page. */
  const jobRequest = (
    sql: string,
    options: Pick<BigQueryQueryOptions, "dryRun" | "jobTimeoutMs" | "defaultDataset" | "location">,
    maxResults: number,
  ): Wire => ({
    query: sql,
    ...(options.location ? { location: options.location } : {}),
    useLegacySql: false,
    dryRun: options.dryRun ?? false,
    maxResults,
    timeoutMs: options.jobTimeoutMs,
    // int64 is a JSON string in the REST schema; the emulator refuses a number.
    jobTimeoutMs: String(options.jobTimeoutMs),
    formatOptions: { useInt64Timestamp: true },
    ...(options.defaultDataset ? { defaultDataset: { projectId: project, datasetId: options.defaultDataset } } : {}),
  });

  /** The path of a job's page: the one `pageToken` names, or the first, for which it waits until the job is complete. */
  function pagePath(
    job: { readonly jobId: string; readonly location?: string },
    maxResults: number,
    jobTimeoutMs: number,
    pageToken: string | undefined,
  ): string {
    const params = new URLSearchParams({
      prettyPrint: "false",
      maxResults: String(maxResults),
      timeoutMs: String(jobTimeoutMs),
      "formatOptions.useInt64Timestamp": "true",
      ...(job.location ? { location: job.location } : {}),
      ...(pageToken === undefined ? {} : { pageToken }),
    });
    return `/queries/${encodeURIComponent(job.jobId)}?${params}`;
  }

  /**
   * What a page that came to its end says beside its rows, asked for with `bearer`.
   *
   * @throws Where it is no page: BigQuery states of each whether the job is complete, or lists rows.
   */
  function factsOf(page: AnswerPage, bearer: string | null): Wire {
    const text = page.said();
    const said = objectOf(text);
    if (typeof said.error === "object" && said.error !== null) throw refusalOf(200, text!, bearer);
    if (typeof said.jobComplete !== "boolean" && !Array.isArray(said.rows)) throw new ConnectionError(NO_ANSWER);
    return said;
  }

  /** `call` for a page of a result, of which nothing was read yet. `rows` is what `AnswerPage` is told of its rows. */
  async function openPage(
    method: "GET" | "POST",
    path: string,
    signal: AbortSignal,
    ran: { bearer: string | null },
    body?: Wire,
    ...rows: [skipped?: number, isAnnounced?: boolean]
  ): Promise<AnswerPage> {
    const held = await lane(signal);
    ran.bearer = held.token;
    held.inFlight += 1;
    let isOver = false;
    const over = () => {
      if (isOver) return;
      isOver = true;
      held.inFlight -= 1;
      retire(held);
    };
    try {
      const answer = await held.node.requestInParts(requestOf(method, path, signal, body));
      const page = new AnswerPage(answer, over, ...rows);
      if (answer.status < 400) return page;
      try {
        throw refusalOf(answer.status, await answer.rest(REFUSAL_BYTES), held.token);
      } finally {
        page.close();
      }
    } catch (error) {
      over();
      throw error;
    }
  }

  /**
   * Best effort, on its own deadline (the caller's signal is spent) and its own transport, closed straight after,
   * so it still goes out when close() is what aborted the query. It carries the bearer of the lane the job last ran
   * on, so it never asks the token source, which close() may have closed.
   */
  async function cancelJob(jobId: string, location: string | undefined, bearer: string | null): Promise<void> {
    const signal = AbortSignal.timeout(5000);
    const query = location ? `?${new URLSearchParams({ location })}` : "";
    try {
      const node = laneTransport(bearer);
      try {
        await send(node, "POST", `/jobs/${encodeURIComponent(jobId)}/cancel${query}`, signal);
      } finally {
        node.close();
      }
    } catch {
      // The job's own jobTimeoutMs still bounds it.
    }
  }

  return {
    async query(sql, options) {
      const started = performance.now();
      let job: { jobId: string; location?: string } | undefined;
      const ran: { bearer: string | null } = { bearer: null };
      try {
        // An abort while this POST is still in flight cannot name the job (jobs.query takes no client job id), so
        // that job runs on, bounded by jobTimeoutMs; jobs.insert with our own id would close it.
        let page = await call(
          "POST",
          queries,
          options.signal,
          jobRequest(sql, options, Math.min(options.maxRows, PAGE_ROWS)),
          ran,
        );
        const first = page;
        job = jobOf(page);

        // Poll until complete, then follow pageToken up to maxRows.
        let fields = fieldsOf(page.schema) ?? [];
        const rows: Record<string, unknown>[] = page.jobComplete === false ? [] : decodeRows(fields, page.rows);
        const pending = () =>
          page.jobComplete === false || (tokenOf(page) !== undefined && rows.length < options.maxRows);
        if (job) {
          while (pending()) {
            const token = page.jobComplete === false ? undefined : tokenOf(page);
            const path = pagePath(job, Math.min(options.maxRows - rows.length, PAGE_ROWS), options.jobTimeoutMs, token);
            page = await call("GET", path, options.signal, undefined, ran);
            fields = fieldsOf(page.schema) ?? fields;
            if (page.jobComplete !== false) rows.push(...decodeRows(fields, page.rows));
          }
        }

        return {
          fields,
          rows: rows.slice(0, options.maxRows),
          ...billingOf(first, page),
          affectedRows: num(first.numDmlAffectedRows ?? page.numDmlAffectedRows),
          executionTimeMs: performance.now() - started,
        };
      } catch (error) {
        if (job) await cancelJob(job.jobId, job.location, ran.bearer);
        throw error;
      }
    },

    async read(sql, options) {
      const started = performance.now();
      const { jobTimeoutMs } = options;
      const ran: { bearer: string | null } = { bearer: null };
      let job: { jobId: string; location?: string } | undefined;
      let page: AnswerPage | undefined;
      /** The path of `page`, by which it can be asked for again; undefined where BigQuery named no job. */
      let path: string | undefined;
      try {
        const signal = options.within();
        // An abort while this POST is in flight cannot name the job, as in `query`.
        page = await openPage("POST", queries, signal, ran, jobRequest(sql, options, PAGE_ROWS));
        const first = await opening(page);
        job = jobOf(first);
        if (job !== undefined) path = pagePath(job, PAGE_ROWS, jobTimeoutMs, undefined);
        let said = first;
        while (said.jobComplete === false) {
          if (path === undefined) throw new ConnectionError(NO_JOB);
          // oxlint-disable-next-line no-await-in-loop -- each request waits for the job as long as it may.
          page = await openPage("GET", path, signal, ran);
          // oxlint-disable-next-line no-await-in-loop -- as above.
          said = await opening(page);
        }
        if (path === undefined && (page.isCut || tokenOf(said) !== undefined)) throw new ConnectionError(NO_JOB);
        return resultOf(first, page, said);
      } catch (error) {
        page?.close();
        if (job !== undefined) await cancelJob(job.jobId, job.location, ran.bearer);
        throw error;
      }

      /**
       * What the first page says beside its rows. One that is not kept whole is read to its end for that: what the job
       * billed stands behind the rows, and no later answer says it.
       */
      async function opening(of: AnswerPage): Promise<Wire> {
        await of.fill();
        await of.skim();
        return factsOf(of, ran.bearer);
      }

      /** The result whose first page is `opened`, which says `facts`, of the job that `first` answered of. */
      function resultOf(first: Wire, opened: AnswerPage, facts: Wire): BigQueryRead {
        const fields = fieldsOf(facts.schema) ?? [];
        const affectedRows = num(first.numDmlAffectedRows ?? facts.numDmlAffectedRows);
        const totalRows = num(facts.totalRows);
        const closed = new AbortController();
        let current: AnswerPage | undefined = opened;
        let answered = 0;
        let billing = billingOf(first, facts);
        let failure: { readonly error: unknown } | undefined;

        /** Asks for the page of `path`, but for its first `skipped` rows. */
        async function ask(skipped: number, isAnnounced: boolean): Promise<void> {
          const signal = AbortSignal.any([options.within(), closed.signal]);
          // Said before a token is asked for: nobody waits for the page.
          if (signal.aborted) throw cancelledError();
          current = await openPage("GET", path!, signal, ran, undefined, skipped, isAnnounced);
        }

        /** Takes what follows `before`, of which every row that it held was read, in its place; nothing at the end. */
        async function follow(before: AnswerPage): Promise<void> {
          // Closed while the last of it came: what is missing is no end.
          if (closed.signal.aborted) throw cancelledError();
          if (before.isCut) return ask(Math.max(before.rows, before.skipped), before.isAnnounced);
          const said = factsOf(before, ran.bearer);
          billing = billingOf(billing, said);
          // Rows that were answered before the page was asked for again, and that it now leaves to the next one.
          const skipped = Math.max(0, before.skipped - before.rows);
          const token = tokenOf(said);
          if (said.jobComplete === false) {
            // The page is not ready: `path` still names it.
          } else if (token === undefined) {
            current = undefined;
            // More rows than BigQuery counted are no failure: each was answered, and none is missing.
            if (affectedRows === null && totalRows !== null && answered < totalRows) {
              throw new ConnectionError(
                `BigQuery sent ${answered.toLocaleString("en-US")} of the result's ${totalRows.toLocaleString("en-US")} rows, so the result is not whole.`,
              );
            }
            return;
          } else {
            // A page without a row says nothing of what the next ones weigh.
            const most = before.rows === 0 ? PAGE_ROWS : Math.ceil((PAGE_BYTES * before.rows) / before.bytes);
            path = pagePath(job!, Math.min(most, LATER_PAGE_ROWS), jobTimeoutMs, token);
          }
          await ask(skipped, before.isAnnounced);
          await current!.fill();
        }

        async function next(): Promise<RowBatch> {
          while (current !== undefined) {
            const page: AnswerPage = current;
            // oxlint-disable-next-line no-await-in-loop -- each part of the result starts where the one before it ended.
            const batch = await page.next();
            if (batch.done) {
              // oxlint-disable-next-line no-await-in-loop -- as above.
              await follow(page);
              continue;
            }
            // What stands behind a large row is kept as any page is, so that no connection waits with it.
            // oxlint-disable-next-line no-await-in-loop -- as above.
            await page.fill();
            page.leave();
            answered += batch.rows.length;
            return { ...batch, rows: batch.rows.map((row) => rowValues(fields, row)) };
          }
          return { rows: [], done: true };
        }

        return {
          fields,
          affectedRows,
          totalRows,
          executionTimeMs: performance.now() - started,
          isSmall: tokenOf(facts) === undefined && opened.bytes <= SMALL_RESULT_BYTES,
          billing: () => billing,
          async read() {
            if (failure !== undefined) throw failure.error;
            try {
              return await next();
            } catch (error) {
              failure = { error };
              current?.close();
              throw error;
            }
          },
          close() {
            closed.abort();
            current?.close();
          },
        };
      }
    },

    async listDatasets(signal) {
      const ids: BigQueryDatasetRef[] = [];
      let pageToken: string | undefined;
      do {
        const params = new URLSearchParams({ maxResults: "1000", ...(pageToken ? { pageToken } : {}) });
        const page = await call("GET", `/datasets?${params}`, signal);
        for (const d of listed(page.datasets)) {
          const id = (d?.datasetReference as Wire | undefined)?.datasetId;
          if (typeof id !== "string") continue;
          ids.push({ id, ...(typeof d?.location === "string" ? { location: d.location } : {}) });
        }
        pageToken = typeof page.nextPageToken === "string" ? page.nextPageToken : undefined;
      } while (pageToken);
      return ids;
    },

    async listTables(dataset, signal) {
      const tables: BigQueryTableRef[] = [];
      let pageToken: string | undefined;
      do {
        const params = new URLSearchParams({ maxResults: "1000", ...(pageToken ? { pageToken } : {}) });
        const page = await call("GET", `/datasets/${encodeURIComponent(dataset)}/tables?${params}`, signal);
        for (const t of listed(page.tables)) {
          const id = (t?.tableReference as Wire | undefined)?.tableId;
          if (typeof id === "string" && typeof t?.type === "string") tables.push({ id, type: t.type });
        }
        pageToken = typeof page.nextPageToken === "string" ? page.nextPageToken : undefined;
      } while (pageToken);
      return tables;
    },

    async getTable(dataset, table, signal) {
      const t = await call(
        "GET",
        `/datasets/${encodeURIComponent(dataset)}/tables/${encodeURIComponent(table)}`,
        signal,
      );
      return { fields: fieldsOf(t.schema) ?? [] };
    },

    close() {
      closed = true;
      current = null;
      for (const held of lanes) held.node.close();
      lanes.clear();
      tokens?.close();
    },
  };
}
