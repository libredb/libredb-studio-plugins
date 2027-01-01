/**
 * The one `GraphClient` implementation: neo4j-driver-lite 6.3.2 with a fixed, audited
 * configuration (Neo4j provider spec 3.3, revisions SR13, SR16, SR21).
 *
 * Every statement runs through `session.run` in a READ session: an auto-commit
 * transaction that the driver never retries once `disableAutoCommitRetries` is set.
 * The transaction functions and `driver.executeQuery` re-run their work on transient
 * errors, so a statement could reach the server twice; this file never calls them, and
 * the seam guard keeps it so. No logger is configured (at debug level the driver logs
 * every statement and row), telemetry is off, and no resolver is installed.
 *
 * Driver configuration, exactly: telemetry off, the caller's user agent, the connection
 * timeout for both the socket and pool acquisition, a pool of twenty, since a result whose
 * rows wait keeps its connection, no transaction retry time, lossless Integers
 * (record-values.ts converts them), notifications off, since the provider reads no
 * notification, and the package's own reader of a connection's messages
 * (bolt-messages.ts), which the patched driver asks for, and then asks how many records
 * to have sent next.
 *
 * Rows are read as they are asked for: a record's row goes into a row queue, which holds
 * the record's connection back while it is full (`BoltRun`), and in the middle of a large
 * record until its row is asked for. `read` answers with the first
 * part and the rest is read as the caller asks; `run` reads the queue to the end for a
 * caller that needs every row, up to `COLLECTED_MAX_BYTES`. A run that is stopped, by its
 * row bound, its caller or its time, loses nothing: it only reads.
 *
 * A custom CA (K2): 6.3.2 reads `trustedCertificates` as FILE PATHS
 * (neo4j-driver-bolt-connection/lib/channel/node/node-channel.js hands each entry to
 * `fs.readFileSync` on every connection) and refuses a trust setting next to a `+s`
 * scheme. So the PEM is written to `<os.tmpdir()>/libredb-neo4j-ca/<sha256 of the PEM>.pem`
 * with mode 0600, in a directory of mode 0700 that must belong to this process's user
 * and be writable by no one else, and reused while its content is the PEM's; the URI
 * becomes `bolt://` with `encrypted` on and `TRUST_CUSTOM_CA_SIGNED_CERTIFICATES`. The
 * driver then verifies the chain against that CA and Node verifies the hostname, so
 * `verify-ca` behaves as `verify-full` (the provider doc says so). A CA certificate is
 * public material; the file mode keeps it from being replaced, not from being read.
 *
 * Cancellation is Neo4j's own: closing the session cancels its result and resets the
 * connection, and the server ends the transaction (measured: `session.close()` returns
 * in 1 to 3 ms and the transaction leaves `SHOW TRANSACTIONS` within 1.5 s, SR22). A
 * client timer one second past the Bolt transaction timeout does the same when the
 * server has not ended the statement itself.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import neo4j, { type AuthToken, type Config, type SessionMode } from "neo4j-driver-lite";
import { type RowBatch, type RowQueue, rowQueue, type SourceEnd } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { compactRecord } from "@libredb/provider-sdk/values";
import { BoltConnections, type BoltMessages, type BoltStatement } from "./bolt-messages";
import {
  type BoltClientConfig,
  COLLECTED_MAX_BYTES,
  type GraphClient,
  GraphClientError,
  type GraphClientErrorCategory,
  type GraphClientFactory,
  type GraphQueryType,
  type GraphRead,
  type GraphRunOptions,
  type GraphRunResult,
  type GraphServerInfo,
  ResultTooLargeError,
} from "./client";
import { MAX_ROW_BYTES, MAX_ROW_CELLS, nextWithheld, type Replaced } from "./record-scan";
import { type BoundedJsonCell, boundedJsonCell, cellWithheldForRow, MAX_CELL_DEPTH } from "./record-values";

/** The narrow shape of a driver record this file reads: a value by position. */
export interface BoltRecord {
  get(index: number): unknown;
}

/** What a run is told of its result: the keys first, each record, then its end or its failure. */
export interface BoltObserver {
  onKeys(keys: readonly PropertyKey[]): void;
  onNext(record: BoltRecord): void;
  onCompleted(summary: { readonly queryType: string }): void;
  onError(error: unknown): void;
}

export interface BoltResult {
  /** Has the driver hand each record to `observer` as it reads it, before it reads the connection's next message. */
  subscribe(observer: BoltObserver): void;
}

export interface BoltSession {
  run(
    statement: string,
    parameters: undefined,
    config: { timeout: number; metadata?: Readonly<Record<string, string>> },
  ): BoltResult;
  close(): Promise<void>;
}

export interface BoltDriver {
  verifyConnectivity(): Promise<unknown>;
  getServerInfo(): Promise<{
    readonly address?: string;
    readonly agent?: string;
    readonly protocolVersion?: { getMajor(): number; getMinor(): number };
  }>;
  session(config: { database?: string; defaultAccessMode: SessionMode; fetchSize: number }): BoltSession;
  close(): Promise<void>;
}

/** The driver's configuration with the member that patches/ adds to it. */
export type BoltDriverConfig = Config & Pick<BoltConnections, "createDechunker">;

/** The members of the driver module this file uses; tests pass a fake with the same shape. */
export interface BoltDriverModule {
  driver(uri: string, auth: AuthToken | undefined, config: BoltDriverConfig): BoltDriver;
  readonly auth: { basic(user: string, password: string): AuthToken };
  readonly session: { readonly READ: SessionMode };
}

const BOLT_SCHEME = /^(bolt|bolt\+s|bolt\+ssc):\/\//;
const CA_DIRECTORY = "libredb-neo4j-ca";
/** The driver pulls at most this many records per batch however large `maxRows` is. */
const MAX_FETCH_SIZE = 1000;
/**
 * The records a run whose rows are read as they are asked for has the server send first, and the fewest it asks for
 * after that. The server does not wait for a client that does not read: it makes every record it was asked for and keeps
 * them. MEASURED 2026-12-28 on Neo4j 5.26.31, with texts of 900 KB nobody read: 501 records took 450 MB of its memory,
 * 50 took 41 MB. Each batch costs a round trip, so the later ones are as large as the records that came allow
 * (`fetchSize` in bolt-messages.ts): 500 small rows take one more than in one batch.
 */
const READ_FETCH_SIZE = 50;
/** The client's own timer fires this long after the Bolt transaction timeout. */
const TIMER_GRACE_MS = 1000;
/** The longest time a timer waits for. A longer one ends after a millisecond. */
const MAX_TIMER_MS = 2_147_483_647;

const QUERY_TYPES: ReadonlySet<string> = new Set<GraphQueryType>(["r", "rw", "w", "s"]);
const SOCKET_CODES = ["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT"];
const TLS_MARKERS = ["self-signed", "self signed", "CERT_", "certificate", "ERR_TLS"];

/**
 * Whether the CA directory is this user's own, with no other user able to write into it.
 *
 * On POSIX that is its owner and its group and other write bits. Windows has neither: `lstat` reports
 * every directory as mode 0o40666 and there is no process uid, so the bits would refuse every directory;
 * the directory sits in the user's own temp directory, whose ACL is the protection there, and only its
 * shape is checked.
 */
export function caDirectoryIsPrivate(
  stat: { readonly mode: number; readonly uid: number; isDirectory(): boolean },
  uid: number | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (!stat.isDirectory()) return false;
  if (platform === "win32") return true;
  return (uid === undefined || stat.uid === uid) && (stat.mode & 0o022) === 0;
}

/**
 * The CA's file, written on first use (see the file header). Throws when the directory
 * is not this user's private directory or the file holds other content.
 */
function trustedCertificateFile(pem: string): string {
  const dir = join(tmpdir(), CA_DIRECTORY);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!caDirectoryIsPrivate(lstatSync(dir), process.getuid?.(), process.platform)) {
    throw new GraphClientError(
      "tls",
      `The CA certificate directory ${dir} is not a directory owned by this user, or is writable by other users, so the CA was not written there`,
    );
  }
  const file = join(dir, `${createHash("sha256").update(pem).digest("hex")}.pem`);
  // One step, no check before it: `wx` creates the file or fails because it exists, so nothing can place a
  // file between a check and the write. An existing file is then read and must hold exactly this PEM.
  try {
    writeFileSync(file, pem, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (readFileSync(file, "utf8") !== pem) {
      throw new GraphClientError("tls", `The file ${file} does not hold the CA certificate its name stands for`);
    }
  }
  return file;
}

function driverArguments(config: BoltClientConfig): { uri: string; driverConfig: Config } {
  if (!BOLT_SCHEME.test(config.uri)) {
    throw new GraphClientError("connection", "The Bolt URI must use bolt://, bolt+s:// or bolt+ssc://");
  }
  const driverConfig: Config = {
    telemetryDisabled: true,
    userAgent: config.userAgent,
    connectionTimeout: config.connectionTimeoutMs,
    connectionAcquisitionTimeout: config.connectionTimeoutMs,
    maxConnectionPoolSize: 20,
    maxTransactionRetryTime: 0,
    disableAutoCommitRetries: true,
    disableLosslessIntegers: false,
    useBigInt: false,
    notificationFilter: { minimumSeverityLevel: "OFF" },
  };
  if (config.trustedCertificatePem === undefined) return { uri: config.uri, driverConfig };

  if (!config.uri.startsWith("bolt+s://")) {
    throw new GraphClientError("tls", "A custom CA certificate needs a bolt+s:// URI");
  }
  return {
    uri: config.uri.replace(/^bolt\+s:/, "bolt:"),
    driverConfig: {
      ...driverConfig,
      encrypted: "ENCRYPTION_ON",
      trust: "TRUST_CUSTOM_CA_SIGNED_CERTIFICATES",
      trustedCertificates: [trustedCertificateFile(config.trustedCertificatePem)],
    },
  };
}

function categoryOfServerCode(code: string): GraphClientErrorCategory {
  if (code === "Neo.ClientError.Statement.AccessMode") return "access-mode";
  if (code === "Neo.ClientError.Security.Forbidden") return "forbidden";
  if (code.startsWith("Neo.ClientError.Security.")) return "auth";
  if (code === "Neo.ClientError.Statement.SyntaxError") return "syntax";
  if (code.startsWith("Neo.ClientError.Transaction.TransactionTimedOut")) return "timeout";
  if (code === "Neo.ClientError.Transaction.Terminated") return "cancelled";
  return "query";
}

/** A driver, socket or server failure as a classified GraphClientError, keeping the server's message. */
function toGraphClientError(error: unknown): GraphClientError {
  if (error instanceof GraphClientError) return error;
  const fields = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  const message = typeof fields.message === "string" ? fields.message : String(error);
  const code = typeof fields.code === "string" ? fields.code : undefined;

  // A server status code decides alone: its message is the server's text, which can
  // quote the statement, so words in it say nothing about the transport.
  if (code?.startsWith("Neo.")) return new GraphClientError(categoryOfServerCode(code), message, code);

  const text = `${code ?? ""} ${message}`;
  let category: GraphClientErrorCategory = "query";
  if (TLS_MARKERS.some((marker) => text.includes(marker))) {
    category = "tls";
  } else if (
    code === "ServiceUnavailable" ||
    code === "SessionExpired" ||
    SOCKET_CODES.some((socket) => text.includes(socket)) ||
    (typeof fields.gqlStatus === "string" && fields.gqlStatus.startsWith("08"))
  ) {
    category = "connection";
  }
  return new GraphClientError(category, message, code);
}

const WARNINGS: Readonly<Record<Replaced, (column: string) => string>> = {
  size: (column) => `A value in column ${column} was larger than 1 MiB as JSON and was replaced by its size.`,
  depth: (column) => `A value in column ${column} was nested deeper than ${MAX_CELL_DEPTH} levels and was replaced.`,
  row: (column) =>
    `A value in column ${column} was replaced by its size, since its row was too large to be answered whole.`,
};

/**
 * Holds a record's cells to what a page can carry: past `MAX_ROW_BYTES` the largest are replaced by their sizes until the
 * row fits. The scan of the record did so by what it took on the wire; here each cell's real size is known.
 *
 * @returns What the row takes as the host counts it, its brackets and commas among it.
 */
function boundRow(cells: BoundedJsonCell[]): number {
  let bytes = cells.reduce((sum, cell) => sum + cell.bytes + 1, 1);
  while (bytes > MAX_ROW_BYTES) {
    const largest = nextWithheld(cells, (cell) => cell.bytes);
    const replacement = cellWithheldForRow(largest);
    cells[cells.indexOf(largest)] = replacement;
    bytes += replacement.bytes - largest.bytes;
  }
  return bytes;
}

function tooWide(columns: number): string {
  return `The result has ${columns} columns, more than the ${MAX_ROW_CELLS} that are read, so it was not read: return fewer`;
}

/**
 * What a value counts for in the queue at the least: a row waits there as values, which can take 40 times their JSON, and
 * the queue goes by bytes.
 */
const WAITING_VALUE_BYTES = 64;

/** What one run is made of. */
interface BoltRunInput {
  readonly driver: BoltDriver;
  readonly accessMode: SessionMode;
  readonly connections: BoltConnections;
  /** Ends the wait for a session's close: called once the driver closed, which leaves such a close unanswered. */
  readonly closing: Set<() => void>;
  readonly statement: string;
  readonly options: GraphRunOptions;
  /** The most records the server is asked for first, and each time where the rows are all to be held. */
  readonly fetchSize: number;
  /** The most its rows may take, where they are all to be held. Without it, they wait until they are read. */
  readonly maxBytes?: number;
}

/**
 * One statement on its way, its rows in a queue until they are read.
 *
 * It is over once, by the first of: the result's end or failure, the record past the row bound, the caller's abort, the
 * client's timer, a caller that wants no more rows. The session is closed then, and the queue is told of the end or the
 * failure once that close settled, so whoever learns of the end finds the connection given back.
 */
class BoltRun implements BoltStatement {
  /** The result's columns, once the server named them. */
  fields: readonly string[] = [];
  queryType: GraphQueryType | undefined;
  /** Whether a record came past the row bound. */
  truncated = false;
  /** One sentence for each column a value was replaced in. */
  readonly warnings: string[] = [];
  /** The rows taken so far, until the first of them were answered. */
  firstRows: (readonly unknown[])[] | undefined = [];
  readonly queue: RowQueue;
  /** Settles once nothing is left of the run. */
  readonly over: Promise<void>;
  readonly wanted: (() => number) | undefined;

  private readonly session: BoltSession;
  private readonly settleOver: () => void;
  private readonly timer: ReturnType<typeof setTimeout>;
  /** The connection its result comes over, once the server answered on it. */
  private connection: BoltMessages | undefined;
  /** How many rows were taken, and what they take as JSON. */
  private count = 0;
  private bytes = 0;
  private concluded = false;
  /** Whether the result came to its end, or to the row bound. */
  private complete = false;
  private readonly warned = new Set<string>();

  constructor(private readonly input: BoltRunInput) {
    const { driver, accessMode, statement, options } = input;
    this.session = driver.session({
      database: options.database,
      defaultAccessMode: accessMode,
      fetchSize: Math.min(options.maxRows + 1, input.fetchSize),
    });
    // The one past the bound too, which says that the bound cut the result.
    if (input.maxBytes === undefined) this.wanted = () => options.maxRows + 1 - this.count;
    this.queue = rowQueue({
      pause: () => this.connection?.hold(this),
      resume: () => this.connection?.goOn(this),
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    this.over = promise;
    this.settleOver = resolve;
    options.signal?.addEventListener("abort", this.onAbort, { once: true });
    this.timer = setTimeout(
      () => this.stop(new GraphClientError("timeout", `The query did not finish within ${options.timeoutMs} ms`)),
      Math.min(options.timeoutMs + TIMER_GRACE_MS, MAX_TIMER_MS),
    );
    try {
      this.session
        .run(statement, undefined, {
          timeout: options.timeoutMs,
          ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
        })
        .subscribe({
          onKeys: (keys) => {
            this.connection = this.input.connections.delivering;
            this.connection.serve(this);
            // Stopped before the server answered at all.
            if (this.concluded) this.connection.passOver(this);
            if (keys.length > MAX_ROW_CELLS) return this.stop(new GraphClientError("too-large", tooWide(keys.length)));
            // Neo4j refuses two output columns of one name but answers an empty one (`RETURN 1 AS \`\``, measured on
            // 5.26), so the names go through `uniqueFieldNames`; each value is read by position.
            this.fields = uniqueFieldNames(keys.map(String));
          },
          onNext: (record) => this.take(record),
          onCompleted: ({ queryType }) => {
            if (this.concluded) return;
            if (QUERY_TYPES.has(queryType)) this.queryType = queryType as GraphQueryType;
            this.complete = true;
            this.conclude();
          },
          onError: (error) => this.conclude(error),
        });
    } catch (error) {
      this.conclude(error);
    }
  }

  /** The next rows, `done` once the run is over. */
  read(): Promise<RowBatch> {
    this.firstRows = undefined;
    return this.queue.read();
  }

  /**
   * Ends a run whose further rows nobody wants, and answers what it knows of the result, the warnings from
   * `warningsAnswered` on.
   *
   * @throws The run's failure, unless a read threw it already.
   */
  async close(warningsAnswered: number): Promise<SourceEnd> {
    // With all the rows the bound allows here, the next message says whether another follows: that one is waited for.
    if (this.count < this.input.options.maxRows) this.stop();
    await this.queue.discard();
    const warnings = this.warnings.slice(warningsAnswered);
    return {
      ...(this.complete ? { rowCount: this.count } : {}),
      ...(this.truncated ? { boundApplied: true as const } : {}),
      ...(warnings.length > 0 ? { warnings: warnings.map((message) => ({ message })) } : {}),
    };
  }

  private readonly onAbort = (): void => {
    this.stop(new GraphClientError("cancelled", "The query was cancelled"));
  };

  /** A large record is on its way: the queue holds the connection back in the middle of it, until its row is asked for. */
  announce(): void {
    if (this.count === this.input.options.maxRows) this.passBound();
    else this.queue.announce(MAX_ROW_BYTES);
  }

  /** A record comes past the row bound, which says that the bound cut the result. */
  private passBound(): void {
    this.truncated = true;
    this.complete = true;
    this.stop();
  }

  /** Takes a record's row. The queue may hold the record's connection back before this returns. */
  private take(record: BoltRecord): void {
    if (this.concluded) return;
    if (this.count === this.input.options.maxRows) return this.passBound();
    const cells = this.fields.map((_, index) => boundedJsonCell(record.get(index)));
    const bytes = boundRow(cells);
    const row = cells.map(({ value, replaced }, index) => {
      const field = this.fields[index]!;
      if (replaced !== undefined && !this.warned.has(field)) {
        this.warned.add(field);
        this.warnings.push(WARNINGS[replaced](field));
      }
      return value;
    });
    this.count += 1;
    this.bytes += bytes;
    this.firstRows?.push(row);
    const values = cells.reduce((sum, cell) => sum + cell.values, 0);
    this.queue.push(row, Math.max(bytes, values * WAITING_VALUE_BYTES));
    const { maxBytes } = this.input;
    if (maxBytes !== undefined && this.bytes > maxBytes) this.stop(new ResultTooLargeError(this.bytes));
  }

  /**
   * Ends a run whose result has not ended. The records still on their way are passed over, so the answer to the
   * session's close, which tells the server to stop, is reached.
   */
  private stop(failure?: GraphClientError): void {
    if (this.concluded) return;
    // First, since a connection that is closed for what it read tells this run too.
    this.conclude(failure);
    this.connection?.passOver(this);
  }

  /** The run is over, with its first `failure` where it has one. */
  private conclude(failure?: unknown): void {
    if (this.concluded) return;
    this.concluded = true;
    clearTimeout(this.timer);
    this.input.options.signal?.removeEventListener("abort", this.onAbort);
    void this.settle(failure);
  }

  private async settle(failure: unknown): Promise<void> {
    let error = failure;
    const { closing } = this.input;
    const { promise: driverClosed, resolve } = Promise.withResolvers<void>();
    closing.add(resolve);
    try {
      await Promise.race([this.session.close(), driverClosed]);
    } catch (closeError) {
      // After a complete result a failed close is the run's failure: the connection the result came over did not end
      // cleanly. After a failure it says nothing more about it.
      error ??= closeError;
    } finally {
      closing.delete(resolve);
    }
    this.settleOver();
    if (error === undefined) this.queue.end();
    else this.queue.fail(toGraphClientError(error));
  }
}

/**
 * The real driver module in the shape above. `neo4j.driver` reads an absent token as
 * the `none` scheme (createAuthManager in neo4j-driver-lite/lib/index.js), which is how
 * a server without authentication is reached, but its declaration requires a token;
 * the one assertion here says what the runtime accepts.
 */
const DRIVER_MODULE: BoltDriverModule = {
  driver: (uri, auth, config) => neo4j.driver(uri, auth as AuthToken, config),
  auth: neo4j.auth,
  session: neo4j.session,
};

/** The client over a given driver module; `createBoltClient` passes the real one. */
export function buildBoltClient(config: BoltClientConfig, lib: BoltDriverModule = DRIVER_MODULE): GraphClient {
  const { uri, driverConfig } = driverArguments(config);
  const auth = config.user ? lib.auth.basic(config.user, config.password ?? "") : undefined;
  const connections = new BoltConnections();
  const closing = new Set<() => void>();
  const driver = lib.driver(uri, auth, { ...driverConfig, createDechunker: connections.createDechunker });

  async function verify(): Promise<GraphServerInfo> {
    try {
      await driver.verifyConnectivity();
      const info = await driver.getServerInfo();
      if (info.address === undefined || info.agent === undefined || info.protocolVersion === undefined) {
        throw new GraphClientError("connection", "The server did not report its address, agent and protocol version");
      }
      const version = info.protocolVersion;
      return {
        address: info.address,
        agent: info.agent,
        protocolVersion: `${version.getMajor()}.${version.getMinor()}`,
      };
    } catch (error) {
      throw toGraphClientError(error);
    }
  }

  function start(statement: string, options: GraphRunOptions, fetchSize: number, maxBytes?: number): BoltRun {
    if (options.signal?.aborted) {
      throw new GraphClientError("cancelled", "The query was cancelled before it was sent");
    }
    try {
      return new BoltRun({
        driver,
        accessMode: lib.session.READ,
        connections,
        closing,
        statement,
        options,
        fetchSize,
        maxBytes,
      });
    } catch (error) {
      throw toGraphClientError(error);
    }
  }

  async function run(statement: string, options: GraphRunOptions): Promise<GraphRunResult> {
    const reading = start(statement, options, MAX_FETCH_SIZE, options.maxBytes ?? COLLECTED_MAX_BYTES);
    /** Each row as its JSON: it waits for the others and for the end, and as values it can take many times as much. */
    const texts: string[] = [];
    // Not in the loop, whose variables would keep the last rows as values while it waits for the next.
    const take = ({ rows, done }: RowBatch): boolean => {
      for (const cells of rows) texts.push(JSON.stringify(cells));
      return done;
    };
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
      done = await reading.read().then(take);
    }
    const { fields, truncated, queryType, warnings } = reading;
    const rows = texts.map((text) => {
      const cells = JSON.parse(text) as unknown[];
      return compactRecord(fields.map((field, index) => [field, cells[index]]));
    });
    return {
      fields,
      rows,
      truncated,
      ...(queryType === undefined ? {} : { queryType }),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async function read(statement: string, options: GraphRunOptions): Promise<GraphRead> {
    const reading = start(statement, options, READ_FETCH_SIZE);
    await reading.queue.filled();
    const { fields, firstRows: rows = [], truncated } = reading;
    const warnings = [...reading.warnings];
    if (reading.queue.ended) return { fields, rows, truncated, warnings };
    reading.firstRows = undefined;
    return {
      fields,
      rows,
      truncated,
      warnings,
      unread: {
        read: () => reading.read(),
        close: () => reading.close(warnings.length),
        over: reading.over,
      },
    };
  }

  async function close(): Promise<void> {
    try {
      await driver.close();
    } finally {
      for (const ended of closing) ended();
    }
  }

  return { verify, run, read, close };
}

export const createBoltClient: GraphClientFactory = (config) => buildBoltClient(config);
