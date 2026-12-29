/**
 * The package's I/O seam (Neo4j provider spec 3.3).
 *
 * The session (`session.ts`), the catalog, the statement gate, the monitoring reads and the
 * agent's proof depend on `GraphClient`, never on the driver: `bolt-client.ts` is the one
 * implementation, and tests implement the
 * interface with fakes or recorded results. The interface runs one literal statement
 * in a READ session and nothing else; there is no parameter, no explicit transaction
 * and no retrying transaction function, so a statement the read policy passed reaches
 * the server exactly once, as the text the user saw.
 *
 * A statement is run in one of two forms: `run` answers every row, for the package's own
 * reads, and `read` answers with the first part of a large result and leaves the rest to
 * be read as it is asked for, for a statement of the caller's.
 *
 * Rows are JSON-safe when they leave the client (`record-values.ts`), so nothing above
 * this seam meets a driver value class.
 */
import { PAGE_MAX_BYTES, type RowReader, type SourceEnd } from "@libredb/provider-sdk/calls";

/** `summary.queryType`: read only, read and write, write only, schema write. */
export type GraphQueryType = "r" | "rw" | "w" | "s";

/** The most a result that is read whole may take, as the JSON of its cells: what one page of Studio's may hold. */
export const COLLECTED_MAX_BYTES = PAGE_MAX_BYTES;

export interface GraphRunOptions {
  /** Undefined runs against the user's home database. */
  readonly database?: string;
  /** The Bolt transaction timeout; the client's own timer fires one second after it. */
  readonly timeoutMs: number;
  /** At most `maxRows + 1` records are read: the extra one only proves the cut. */
  readonly maxRows: number;
  /**
   * The most the rows of a `run` may take as JSON, without the names of their columns; `COLLECTED_MAX_BYTES` without it.
   * A caller that states less words the refusal itself: `ResultTooLargeError` speaks of that bound.
   */
  readonly maxBytes?: number;
  /** An abort closes the session, which is how Neo4j cancels a running statement. */
  readonly signal?: AbortSignal;
  /** Transaction metadata, shown by `SHOW TRANSACTIONS` and in the query log. */
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface GraphRunResult {
  readonly fields: readonly string[];
  /** JSON-safe rows keyed by field. */
  readonly rows: readonly Record<string, unknown>[];
  /** True when a record beyond `maxRows` existed; the summary is then not read. */
  readonly truncated: boolean;
  /** `summary.queryType`, when the summary was read. */
  readonly queryType?: GraphQueryType;
  /** One sentence per column whose value was replaced by the cell bound (SR16); absent when none. */
  readonly warnings?: readonly string[];
}

/** A run whose rows are read as they are asked for. */
export interface GraphRead {
  readonly fields: readonly string[];
  /** The JSON-safe rows that are here, each in the order of `fields`: every one, unless some are `unread`. */
  readonly rows: readonly (readonly unknown[])[];
  /** True when a record beyond `maxRows` existed, of a run that has ended. */
  readonly truncated: boolean;
  /** One sentence per column whose value was replaced so far. */
  readonly warnings: readonly string[];
  /** The rows of a result that has not ended, those in `rows` again before the ones that follow. */
  readonly unread?: UnreadRows;
}

/** The rows of a run that goes on. */
export interface UnreadRows extends RowReader {
  /**
   * Ends the run, and answers its row count and whether the row bound cut it where it came to its end, and the warnings
   * after the ones answered.
   */
  close(): Promise<SourceEnd>;
  /** Settles once the run is over, however it ended: nothing is left to cancel. */
  readonly over: Promise<void>;
}

export interface GraphServerInfo {
  readonly address: string;
  readonly agent: string;
  /** Bolt protocol version as `<major>.<minor>`. */
  readonly protocolVersion: string;
}

export interface GraphClient {
  verify(): Promise<GraphServerInfo>;
  /** Every row of the result; one larger than a page of Studio's fails as a `ResultTooLargeError`. */
  run(statement: string, options: GraphRunOptions): Promise<GraphRunResult>;
  /** The result once it ended or its first part is here, whichever is first. */
  read(statement: string, options: GraphRunOptions): Promise<GraphRead>;
  close(): Promise<void>;
}

export type GraphClientErrorCategory =
  | "auth"
  | "connection"
  | "tls"
  | "timeout"
  | "cancelled"
  /** A write the READ session refused: the server's code shows a write. */
  | "access-mode"
  /** A statement the server refused for the user's privileges, read or write: the code does not say which. */
  | "forbidden"
  | "syntax"
  /** A result that is not read: one needed whole that is not held (`ResultTooLargeError`), or of too many columns. */
  | "too-large"
  | "query";

/** A failure of the transport or the server, classified; the message is the server's own where it gave one. */
export class GraphClientError extends Error {
  // Declared, never defined as fields, so an absent code is an absent property under
  // every class-field semantics (Bun defines declared fields as undefined otherwise).
  declare readonly category: GraphClientErrorCategory;
  /** The server's or the driver's status code, e.g. `Neo.ClientError.Statement.AccessMode`. */
  declare readonly code?: string;
  constructor(category: GraphClientErrorCategory, message: string, code?: string) {
    super(message);
    this.name = "GraphClientError";
    this.category = category;
    if (code !== undefined) this.code = code;
  }
}

/** A result that had to be read whole and is larger than that allows; the run was stopped at `bytes` of rows. */
export class ResultTooLargeError extends GraphClientError {
  declare readonly bytes: number;
  constructor(bytes: number) {
    super(
      "too-large",
      "The result is larger than 32 MiB and is needed whole, so it was not read: ask for fewer rows or for less of each value",
    );
    this.name = "ResultTooLargeError";
    this.bytes = bytes;
  }
}

export interface BoltClientConfig {
  /** `bolt://`, `bolt+s://` or `bolt+ssc://` only: never a routing `neo4j` scheme. */
  readonly uri: string;
  readonly user?: string;
  readonly password?: string;
  /** PEM text of a CA to trust instead of the system store; needs a `bolt+s://` URI. */
  readonly trustedCertificatePem?: string;
  readonly connectionTimeoutMs: number;
  readonly userAgent: string;
}

export type GraphClientFactory = (config: BoltClientConfig) => GraphClient;
