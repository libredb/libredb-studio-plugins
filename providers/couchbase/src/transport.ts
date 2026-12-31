/**
 * Couchbase transport seam (issue #262, decision 2)
 *
 * Provider logic never talks to the cluster directly. It goes through this
 * interface, so adopting the official SDK later is an additive change (one new
 * file implementing the same contract) rather than a rewrite of the provider.
 *
 * The types below are deliberately NEUTRAL: they describe what a caller needs,
 * not how any single source encodes it. An HTTP implementation and a future SDK
 * implementation can both produce this shape without inventing fields. Keeping
 * the wire envelope out of this file is what makes the seam real - a guard test
 * asserts the envelope identifiers appear only in http-transport.ts.
 *
 * This file is purely structural: no I/O, no wire-format vocabulary.
 */
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import type { LookupSource, TransportFailureKind } from "@libredb/provider-sdk/net";

/** A single result row. Couchbase documents are JSON objects. */
export type CouchbaseRow = Record<string, unknown>;

/**
 * A fully qualified collection inside a bucket.
 * Couchbase nests cluster > bucket > scope > collection; the bucket is pinned
 * by the connection, so a keyspace only needs the lower three levels.
 */
export interface Keyspace {
  bucket: string;
  scope: string;
  collection: string;
}

/**
 * A non-fatal notice the cluster attached to a completed statement.
 *
 * The code is OPTIONAL because it reaches the user (#273): substituting a zero for
 * an entry that carried none would put a code on screen the cluster never sent,
 * and zero is a legal code, so nothing downstream could tell the two apart.
 */
export interface CouchbaseWarning {
  code?: number;
  message: string;
}

/**
 * Normalized outcome of one SQL++ statement.
 *
 * `fieldNames` is null when the source cannot tell which columns a statement
 * produced - a `SELECT *` projection nests whole documents under the keyspace
 * name and advertises only a wildcard, so the caller derives columns from the
 * rows instead.
 */
export interface CouchbaseQueryResult {
  rows: CouchbaseRow[];
  fieldNames: string[] | null;
  executionTimeMs: number;
  mutationCount: number;
  warnings: CouchbaseWarning[];
}

/**
 * Index freshness for a statement.
 *
 * The query service defaults to `not_bounded`, which reads the index in
 * whatever state it happens to be in. That is unacceptable for an interactive
 * editor: verified against Couchbase Server 8.0.2, a SELECT issued immediately
 * after an INSERT returned zero rows while COUNT(*) already returned three, and
 * the same SELECT returned three rows seconds later. The transport therefore
 * sends `request_plus` by default so a user always sees their own writes;
 * callers that prefer latency over freshness opt into `not_bounded`.
 */
export type CouchbaseScanConsistency = "not_bounded" | "request_plus";

/**
 * The bound every request carries: the caller's signal, which carries the call's deadline and any cancel and ends the
 * wait the moment it fires.
 */
export interface RequestOpts {
  readonly signal: AbortSignal;
}

/** Per-statement options. */
export interface QueryOpts extends RequestOpts {
  /** Positional parameters for `$1`-style placeholders. */
  args?: unknown[];
  /** Server-side statement timeout in milliseconds. */
  timeoutMs?: number;
  /** Reject any statement that would mutate data. */
  readonly?: boolean;
  /** Plan/timing detail the cluster should attach to the response. */
  profile?: "off" | "phases" | "timings";
  /** Override the read-your-writes default. */
  scanConsistency?: CouchbaseScanConsistency;
}

/** What a statement says once its rows are over. */
export type CouchbaseStatementEnd = Omit<CouchbaseQueryResult, "rows" | "fieldNames">;

/** The options of a statement whose rows are read as they are asked for. */
export interface StatementOpts extends RequestOpts {
  /** When the call's time ends, by `Date.now()`: what is left of it as the statement is sent is the server's limit. */
  readonly deadline: number;
  /** Whether the statement only reads (`onlyReads` in `reading.ts`), so that the server may stop it where it stands. */
  readonly readsOnly: boolean;
}

/** The answer to one statement, sent with the first read and read as its caller asks. */
export interface CouchbaseAnswer {
  /** Whether the statement ended well and every row of it was read. */
  readonly ended: boolean;
  /** As on `CouchbaseQueryResult`, known before the first row. */
  readonly fieldNames: string[] | null;
  /**
   * What the end said, once it was read. It stays null where the statement ended after its call or its session, and rows
   * nobody read were dropped then.
   */
  readonly end: CouchbaseStatementEnd | null;
  /**
   * The rows read so far, or with the `end` all the statement answered, and about how many bytes the ones read took as
   * the server sent them.
   */
  readonly rowCount: number;
  readonly rowBytes: number;
  /** Set by a read that found the next row to be a large one, of which it read only the beginning: the most it takes. */
  readonly nextRowBytes: number | undefined;
  /** Whether a row that is a list has items that are shown as their text, since it has too many to be read. */
  readonly hasTextItems: boolean;
  /**
   * The rows that came next, which may be none before the end. One call at a time. A failure is the statement's end, and
   * every later read fails with it again.
   */
  read(): Promise<readonly unknown[]>;
  /**
   * Lets go of the rows. A statement that only reads is stopped by it; any other is read to its end, which this waits
   * for, and its failure there is thrown.
   */
  close(): Promise<void>;
}

/**
 * The bounds of one request on the agent path: the caller's signal, and the most bytes the answer may hold, past which
 * the request fails rather than reading on.
 */
export interface AgentRequestOpts extends RequestOpts {
  readonly maxResponseBytes: number;
}

/** One agent statement's request: its bounds, the server-side timeout, and the `readonly` request flag. */
export interface AgentQueryOpts extends AgentRequestOpts {
  readonly timeoutMs: number;
  readonly readonly: boolean;
}

/**
 * The seam itself.
 *
 * `manage()` stays HTTP permanently: cluster and bucket runtime statistics
 * (`/pools/default`, `/pools/default/buckets/<bucket>`) have no SDK equivalent,
 * so overview, performance and storage metrics need it under any transport.
 */
export interface CouchbaseTransport {
  readonly kind: "http";
  query(stmt: string, o: QueryOpts): Promise<CouchbaseQueryResult>;
  /**
   * One statement whose rows are read as they are asked for (`CouchbaseAnswer`), on sockets of its own kind, so that rows
   * nobody has asked for yet keep no other read of the session waiting.
   */
  start(stmt: string, o: StatementOpts): CouchbaseAnswer;
  manage<T>(path: string, o: RequestOpts): Promise<T>;
  /** SDK extension point: KV range scan. Not available over HTTP. */
  scanDocuments?(ks: Keyspace, limit: number, skip: number): Promise<CouchbaseRow[]>;
  /**
   * The agent path: one statement on a request of its own, carrying everything it runs with (the statement, its
   * timeout, the `readonly` flag, the scan consistency and the bucket's query context) and nothing a previous request
   * set, bounded by the caller's signal and byte cap.
   */
  agentQuery(stmt: string, o: AgentQueryOpts): Promise<CouchbaseQueryResult>;
  /** The roles of the connection's user, as the cluster answers them, on the agent path's bounds. */
  whoami(o: AgentRequestOpts): Promise<unknown>;
  /**
   * Ends every statement that only reads, sends none that still waits to be sent, and waits for the end of any other that
   * was started, before it lets go of its sockets.
   */
  close(): Promise<void>;
}

/** What the transport dials: the connection's fields as the open resolved them, and its SSL / TLS settings. */
export interface CouchbaseEndpoint {
  /** The management host; `localhost` when absent. */
  readonly host?: string;
  /** The management port; when absent the default for the scheme, after an SRV lookup of the host. */
  readonly port?: number;
  readonly user?: string;
  readonly password?: string;
  /** The bucket every statement's query context pins, or absent when the connection pins none. */
  readonly bucket?: string;
  /** The open's SSL / TLS settings (`ctx.tls`); absent or `disable` for plain http. */
  readonly tls?: TlsSettings;
}

/**
 * Builds the transport one session sends every request over: to `endpoint`, each socket dialled through the lookup
 * `lookup` answers, which the open passes as its call's socket egress service.
 */
export type OpenCouchbaseTransport = (endpoint: CouchbaseEndpoint, lookup: LookupSource) => CouchbaseTransport;

/**
 * Normalized transport failure.
 *
 * `code` is a single numeric space: SQL++ error codes (3000 syntax, 4000 no
 * index, 13014 missing credentials, ...) and HTTP codes (401, 403, 503) both
 * land here, so provider-level mapping has one thing to switch on. `retriable`
 * marks failures that are worth repeating (timeouts, CAS conflicts, a query
 * node that is not ready yet) as opposed to ones that need a user fix.
 * `failure` is set only on a request that got no answer to read: how it failed
 * (a deadline, a cancel, an answer past its bound, a redirect, a connection
 * fault), as the SDK's transport names it, so the provider tells them apart
 * without reading the sentence.
 */
export class CouchbaseError extends Error {
  constructor(
    message: string,
    public readonly code: number,
    public readonly retriable: boolean = false,
    public readonly failure?: TransportFailureKind,
  ) {
    super(message);
    this.name = "CouchbaseError";
    Object.setPrototypeOf(this, CouchbaseError.prototype);
  }
}
