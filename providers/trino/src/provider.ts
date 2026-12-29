/**
 * Trino's provider calls: standard SQL over Trino's client protocol, every statement, catalog read and metric through
 * the `TrinoTransport` seam, so this module never names an endpoint, a header or a page of the exchange, and
 * `seam-guard.test.ts` fails the build if it starts to. The wire lives in `http-transport.ts`; the catalog and
 * `system.runtime` reads live in `introspect.ts`; the object tree, source and edit in `object-calls.ts`; the agent's
 * boundary in `agent-boundary.ts`; the connection's resolution in `connection.ts`; the error kinds in `errors.ts`.
 *
 * Six behaviours measured against a live Trino 476 on 2026-08-20 shape almost everything here, and each produces a
 * wrong answer or a hard failure if forgotten:
 *
 * - `OFFSET` COMES BEFORE `LIMIT`, not after. Measured, `... LIMIT 3 OFFSET 1` answers `line 1:47: mismatched input
 *   'OFFSET'. Expecting: <EOF>` while `... OFFSET 1 LIMIT 3` returns the rows. The manifest states the `offset-limit`
 *   paging clause, so Studio's host writes the page in Trino's order and this module never rewrites a statement.
 * - A TRAILING SEMICOLON IS A SYNTAX ERROR. Measured, `SELECT 1;` answers `line 1:9: mismatched input ';'`. The
 *   manifest states no terminator, so the query generators emit none, and the transport cuts one a caller wrote.
 * - TRINO DECLARES NO KEYS AND NO INDEXES, anywhere. Its `information_schema` holds eight views and neither
 *   `table_constraints` nor `key_column_usage` is among them, so the manifest offers no inline row edit and no index
 *   panel.
 * - THE ENGINE'S GRAMMAR AND THE CONNECTOR'S CAPABILITIES ARE DIFFERENT THINGS. `CREATE TABLE` is in the grammar and
 *   works on the memory connector (measured); `UPDATE`/`DELETE` are in the grammar and the same connector answers
 *   `This connector does not support modifying table rows`. No statement is special-cased here, because the
 *   connector's own message names the boundary better than anything this module could substitute.
 * - CANCELLATION IS A REAL ACT, not the absence of a request. Abandoning the exchange leaves the statement running on
 *   the cluster, so `cancel` exists and the id it needs is learned while the statement is still in flight.
 * - `CALL system.runtime.kill_query` REALLY KILLS, live-verified end to end: the target's exchange then fails with
 *   `ADMINISTRATIVELY_KILLED` and carries the message. That is the one maintenance operation this engine has.
 *
 * Agent statements (a read-only execute) run only on a session opened under the agent read-only profile, on a server
 * whose access control refuses this user every catalog's table functions and catalog management, proven at the open
 * and again before every statement, and each runs inside a read-only transaction Studio rolls back; only one SELECT is
 * sent (`agent-boundary.ts`).
 *
 * EVERY REQUEST GOES THROUGH THE CALL'S EGRESS SERVICE: the transport the open builds resolves each host it dials
 * through the lookup the open's `ctx.socketEgress` answers, and an open with no service dials nothing.
 */

import { randomBytes } from "node:crypto";
import {
  type CallContext,
  CallRefusalError,
  type CancelAnswer,
  type CancelRequest,
  type Column,
  type ExecuteAnswer,
  type ExecuteRequest,
  type HealthInfo,
  type MaintenanceRunAnswer,
  type MaintenanceRunRequest,
  type MonitoringPanelAnswer,
  type MonitoringPanelRequest,
  type OpenAnswer,
  type OpenCaution,
  type OpenContext,
  type ProviderImpl,
  type ReadBudget,
  type ReadOnlyExecute,
  type ResultSource,
  type RowBatch,
  ROW_QUEUE_BYTES,
  ROW_QUEUE_ROWS,
  readerSource,
  rowsSource,
  type SourceEnd,
  type Warning,
} from "@libredb/provider-sdk/calls";
import {
  proveTrinoAgentBoundary,
  readTrinoCatalogs,
  TRINO_CATALOG_LIST_STATEMENT,
  trinoAgentStatementRefusal,
} from "./agent-boundary";
import { egressLookup, resolveEndpoint } from "./connection";
import {
  mapTrinoError,
  TrinoConfigError,
  TrinoConnectionError,
  TrinoError,
  TrinoProfileError,
  TrinoQueryError,
  TrinoRefusedBeforeSendError,
  toThrown,
} from "./errors";
import {
  getActiveSessions as readActiveSessions,
  getHealth as readHealth,
  getOverview as readOverview,
  getPerformanceMetrics as readPerformanceMetrics,
  getSlowQueries as readSlowQueries,
  getStorageStats as readStorageStats,
  getTableStats as readTableStats,
  type TrinoQueryRunner,
  trinoKillQuerySql,
} from "./introspect";
import { source, tree } from "./object-calls";
import { readIdentifier } from "./objects";
import { type Product, productOf } from "./product";
import { refuseAct, refuseWrite } from "./read-only";
import { ReadOnlyAnswer } from "./read-only-answer";
import { onlyReads } from "./reading";
import {
  DEFAULT_USER,
  type OpenTrinoTransport,
  type TrinoAnswer,
  TrinoAnswerTooLargeError,
  type TrinoQueryResult,
  type TrinoRow,
  type TrinoTransport,
  TrinoTransportError,
} from "./transport";
import { edit } from "./view-edit";

// ============================================================================
// Constants
// ============================================================================

/**
 * The cheapest statement the coordinator will answer, sent at the open so a wrong port, a proxy in front of the
 * cluster, a Trino UI port that is not the client protocol and a refused credential all surface while the user is
 * still looking at the connection form.
 *
 * It needs no catalog, which matters: a connection may pin a catalog the cluster does not have, and that is a
 * schema-tree failure with a precise message rather than a reason to refuse the connection.
 */
const CONNECT_PROBE_SQL = "SELECT 1";

/** The deadline of the access control check at the open of a session that sends statements. */
const AGENT_CHECK_TIMEOUT_MS = 30000;

/** The most bytes of rows one answer of the check may hold: a catalog list or one catalog's system functions. */
const AGENT_CHECK_MAX_ROW_BYTES = 1048576;

/**
 * How long a rollback may take, on a deadline of its own: the call's deadline may be the reason it is being sent.
 * Measured on 476, a rollback ends an open transaction and one a refused statement aborted alike (capture 03).
 */
const AGENT_ROLLBACK_TIMEOUT_MS = 5000;

/** How many times one agent call proves the access control before it gives up on a catalog list that keeps changing. */
const AGENT_PROOF_ATTEMPTS = 2;

/** What `kill_query` records against the statement it terminates. */
const KILL_MESSAGE = "Terminated from LibreDB Studio";

/** The caution an open answers when the connection pins a catalog the cluster does not list (the manifest's id). */
const PINNED_CATALOG_MISSING = "pinned-catalog-missing";

/** The opening of the time refusal, Studio's shared sentence for the budget, copied here since a package imports nothing from Studio. */
const TIME_BUDGET_PREFIX = "Read-only execution exceeded the time budget";

/** The opening of the row refusal, Studio's shared sentence for the budget. */
const ROW_BUDGET_PREFIX = "Read-only execution exceeded the row budget";

/** The opening of the byte refusal, the row prefix's twin. */
const BYTE_BUDGET_PREFIX = "Read-only execution exceeded the byte budget";

/** The refusal of a read-only execute on a session the open did not prove read-only. */
const READ_ONLY_PROFILE_REQUIRED = "Read-only execution requires a provider opened under the agent read-only profile";

/** The refusal of the estimating plan mode: the agent's plan for Trino is a composed statement. */
const NO_ESTIMATING_PLAN = "Trino composes no estimating plan for the agent";

/**
 * The refusal of an agent open on a connection that pins the system catalog, whose runtime tables hold the text of
 * every user's queries: the fence refuses a statement that names it, and unqualified names would not.
 */
const SYSTEM_CATALOG_PINNED =
  "The agent read-only execution profile needs a Trino connection that pins a catalog other than system: the system catalog's runtime tables hold the text of every user's queries on this server, and a statement's unqualified names would read them. Pin the catalog that holds the data. Nothing was sent.";

/**
 * The operations whose whole effect is on a session this client does not keep.
 *
 * The engine's own `updateType` strings, verbatim, because that is the only field that distinguishes them: measured,
 * `SET SESSION` answers `updateType: "SET SESSION"` with an empty column declaration and no error at all.
 */
const SESSION_SCOPED_OPERATIONS = new Set(["SET SESSION", "RESET SESSION", "USE", "PREPARE", "DEALLOCATE"]);

// ============================================================================
// The session
// ============================================================================

/** One open session. */
export interface TrinoSession {
  readonly transport: TrinoTransport;
  readonly product: Product;
  /**
   * Opened under the read-only policy to be sent statements (`policy.readOnly` and `policy.sendsStatements`): only then
   * did the open prove the server's access control, and only then does an execute arrive as a read-only execute. A
   * read-only session sent no statement (the metadata session an agent's grounding reads) opens unproven, as an editor
   * session does, so plan mode keeps grounding on any server with no check sent.
   */
  readonly readOnlyProfile: boolean;
  /**
   * Why the session changes nothing, on a read-only connection of a product whose writes are guarded: then a statement
   * that is not known to only read is refused, and one that is runs in a read-only transaction of the server.
   */
  readonly readOnly: string | undefined;
  /** The catalog the connection pins (its `database` field), which the overview and health read; absent when none. */
  readonly catalog: string | undefined;
  /** The schema the connection pins, which marks the session's own schema in the object tree; absent when none. */
  readonly schema: string | undefined;
  /**
   * The coordinator's id for each statement this session started, keyed by the caller's run id.
   *
   * Two different ids, and the indirection is not avoidable: the editor names a run before it sends anything, while the
   * coordinator's id exists only once the statement has been accepted. The cancel can only know the first, so
   * something has to hold the pairing, and the statement's own exchange is the only place the second is announced.
   */
  readonly running: Map<string, string>;
  /** The user every statement runs as, as the server is told it: the server compares the case of a user's name. */
  readonly user: string;
  /** The answers of statements that only read and are not over, which the close of the session ends on the cluster. */
  readonly reading: Set<TrinoAnswer>;
  /** The answers in a read-only transaction that are not over, keyed by the caller's run id. */
  readonly inTransaction: Map<string, ReadOnlyAnswer>;
}

/** Why an open's session changes nothing, where the user or the operator said so. */
function readOnlyReason({ policy, seedId }: OpenContext, { guardsWrites }: Product): string | undefined {
  if (!guardsWrites || !policy.refuseWrites) return undefined;
  return seedId === undefined
    ? "This connection is read-only: turn off Read-only in its settings to write."
    : "This connection is read-only (set in the operator's seed file).";
}

/** A failure's own words, for a sentence that wraps it. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A failure of the open: a credential, configuration or profile refusal as itself, a failure that is not ours (the
 * egress service's refusal, a defect) as itself, and every other one a connection failure naming the coordinator's own
 * words, since a refused credential is not a connectivity problem and saying so would send the user to check their
 * host. The answer of the other product's server is told as what it is.
 */
function describeConnectFailure(error: unknown, { dialect, otherServer }: Product): unknown {
  if (error instanceof TrinoTransportError && error.message.endsWith(otherServer.answer)) {
    return new TrinoConfigError(otherServer.sentence);
  }
  const mapped = mapTrinoError(error);
  if (!(mapped instanceof TrinoError)) return mapped;
  if (mapped.kind === "authentication" || mapped.kind === "config" || mapped.kind === "execution-profile") {
    return mapped;
  }
  return new TrinoConnectionError(`Failed to connect to ${dialect.displayName}: ${mapped.message}`);
}

/**
 * The pinned catalog's absence, as the caution the manifest declares, or null when there is nothing to say.
 *
 * Null in three cases, each deliberate: no catalog is pinned, the cluster lists the pinned one, or the listing itself
 * was refused by the cluster: the connection is proven either way, so a cluster that withholds `system.metadata` keeps
 * the behaviour it had rather than gaining a new refusal. A failure that is not the coordinator's (the egress
 * service's refusal, a defect) raises as itself. The comparison ignores case because the catalog header is an
 * identifier the coordinator folds before resolving it, so a connection pinned `TPCH` reaches the cluster as `tpch`.
 */
async function probePinnedCatalog(
  transport: TrinoTransport,
  { statements }: Product,
  pinned: string | undefined,
  signal: AbortSignal,
): Promise<OpenCaution | null> {
  if (pinned === undefined || pinned === "") return null;

  let rows: TrinoRow[];
  try {
    rows = (await transport.query(statements.catalogList, { signal })).rows;
  } catch (error) {
    if (error instanceof TrinoTransportError) return null;
    throw error;
  }

  const present = rows.some((row) => {
    const name = readIdentifier(row.catalogName);
    return name !== null && name.toLowerCase() === pinned.toLowerCase();
  });
  return present ? null : { id: PINNED_CATALOG_MISSING };
}

/**
 * Refuses a server whose version is not of the form the product's releases have, for a product that states one: the
 * other product's, reached in a way that did not tell the two apart. A server that refuses to say its version is let
 * be, since its access control may close the `system` catalog to this user.
 */
async function checkVersion(transport: TrinoTransport, product: Product, signal: AbortSignal): Promise<void> {
  if (product.versionForm === undefined) return;
  let rows: TrinoRow[];
  try {
    rows = (await transport.query(product.dialect.versionQuery, { signal })).rows;
  } catch (error) {
    if (error instanceof TrinoTransportError && error.code !== null) return;
    throw error;
  }
  const version = readIdentifier(rows[0]?.version);
  if (version !== null && !product.versionForm.test(version)) throw new TrinoConfigError(product.otherServer.sentence);
}

/**
 * Opens one session over the transport `openTransport` builds.
 *
 * A host is the only requirement. The catalog is NOT required, deliberately: a connection with no catalog still runs
 * every fully qualified statement - `SELECT * FROM tpch.sf1.nation` needs no session catalog at all - and the whole of
 * `system.runtime`, so refusing to open without one would refuse a connection that works.
 *
 * The open sends `SELECT 1`, asks a product that states the form of its versions for its own, then lists the catalogs
 * to caution about a pinned one the cluster does not have, and, for a session that will be sent an agent's statements,
 * proves the access control (`proveTrinoAgentBoundary`), each of its statements in a read-only transaction of its own.
 * A session that will be sent an agent's statements never pins the system catalog, which is refused before anything is
 * sent.
 */
export async function openSession(
  openTransport: OpenTrinoTransport,
  ctx: OpenContext,
): Promise<OpenAnswer<TrinoSession>> {
  try {
    const product = productOf(ctx.engine);
    const { dialect } = product;
    const readOnlyProfile = ctx.policy.readOnly && ctx.policy.sendsStatements;
    if (readOnlyProfile && product.closedAgent !== undefined) {
      throw new TrinoProfileError(product.closedAgent, "PROFILE_UNSUPPORTED_TARGET");
    }
    const host = ctx.connection.host;
    if (host === undefined || host === "") throw new TrinoConfigError(`${dialect.displayName} requires a host`);
    const endpoint = resolveEndpoint(ctx, dialect);
    if (readOnlyProfile && endpoint.catalog?.trim().toLowerCase() === "system") {
      throw new TrinoProfileError(SYSTEM_CATALOG_PINNED, "PROFILE_UNSUPPORTED_TARGET");
    }
    const lookup = egressLookup(ctx, dialect);
    let transport: TrinoTransport | undefined;
    let caution: OpenCaution | null;
    try {
      // Built inside the guard because the constructor itself refuses one configuration: a password over plain HTTP,
      // which the coordinator rejects with HTTP 401 even when authentication is switched off.
      transport = openTransport(dialect, endpoint, lookup);
      await transport.query(CONNECT_PROBE_SQL, { signal: ctx.signal });
      await checkVersion(transport, product, ctx.signal);
      // AFTER the probe, never instead of it: the probe is what proves the coordinator answers, and this check only
      // says more when it did.
      caution = await probePinnedCatalog(transport, product, endpoint.catalog, ctx.signal);
      if (readOnlyProfile) {
        await proveAgentBoundary(transport, AbortSignal.any([ctx.signal, AbortSignal.timeout(AGENT_CHECK_TIMEOUT_MS)]));
      }
    } catch (error) {
      await transport?.close();
      throw error instanceof TrinoProfileError ? error : describeConnectFailure(error, product);
    }
    const session: TrinoSession = {
      transport,
      product,
      readOnlyProfile,
      readOnly: readOnlyReason(ctx, product),
      catalog: endpoint.catalog,
      schema: endpoint.schema,
      user: endpoint.user ?? DEFAULT_USER,
      running: new Map(),
      reading: new Set(),
      inTransaction: new Map(),
    };
    return {
      handle: session,
      ...(endpoint.user === undefined ? {} : { engineUser: endpoint.user }),
      ...(caution === null ? {} : { cautions: [caution] }),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

/**
 * Ends the statements that only read and whose rows nobody will read now, forgets every statement it was tracking for
 * the cancel, and releases the session's transport, which has to be open for the first of these. A statement that may
 * write is left to the cluster, where it may still end by itself, and one that was not submitted yet never is.
 */
export async function closeSession(session: TrinoSession): Promise<void> {
  session.running.clear();
  session.inTransaction.clear();
  // First, since each read that is ended leaves its connection to the next statement in line.
  session.transport.stopSubmitting();
  // A statement or a transaction whose end fails here fails nothing: the server ends one that nobody asks for.
  await Promise.all([...session.reading].map((answer) => answer.stop()));
  await session.transport.close();
}

// ============================================================================
// Console execute
// ============================================================================

/**
 * The notices this run earned: the engine's own remarks, plus one this client owes the user.
 *
 * The second one is the reason this is not a one-line map. This transport sends every statement independently and
 * keeps none of the session the coordinator offers back, so `SET SESSION`, `USE`, `PREPARE` and `DEALLOCATE` all
 * report success and then have no effect on the next statement. Nothing else in the answer distinguishes them from a
 * statement that worked, so a user who sets a session property and watches the next query ignore it would have no way
 * to find out why.
 */
function engineWarnings({ dialect }: Product, result: Omit<TrinoQueryResult, "rows">): Warning[] {
  const warnings: Warning[] = result.warnings.map((warning) => ({ message: warning.message }));

  if (result.operation !== null && SESSION_SCOPED_OPERATIONS.has(result.operation)) {
    warnings.push({
      message: `"${result.operation}" succeeded, but each statement is sent on its own connection, so it will not affect the next one. Set Catalog Name and Schema Name on the ${dialect.displayName} connection for a persistent namespace, or qualify names in full.`,
    });
  }

  return warnings;
}

/** The declared columns of a result, none where the server declared none. */
function columnsOf({ fieldNames, columnTypes }: Pick<TrinoQueryResult, "fieldNames" | "columnTypes">): Column[] {
  const types = columnTypes ?? {};
  return (fieldNames ?? []).map((name) => {
    const type = Object.hasOwn(types, name) ? types[name] : undefined;
    return type === undefined ? { name } : { name, type };
  });
}

/**
 * The transport's result, read to its end, as console execute answers it, `rows` positional under its fields.
 *
 * Three things this does NOT do, each deliberate:
 *
 * - No renaming of the declared columns. The seam already guarantees they are unique, which is not free: measured,
 *   `SELECT 1 AS c, 2 AS c` really declares two columns called `c`, and the transport is where the second one
 *   survives.
 * - No second duration where the coordinator reported its own. Its elapsed time is what the statement took on the
 *   cluster; the time measured here, which includes the client's own page-following, stands in only when the server
 *   sent none.
 * - No coercion of a value. A `decimal` arrives as the string `"1.23"` and a `varbinary` as base64; parsing either into
 *   a JS number is the one place precision would be destroyed, so the wire's own encoding reaches the grid.
 *
 * The count is the rows returned, or, for a statement that returned none and changed something, the rows it changed:
 * `INSERT` reports both (measured: an `updateCount` of 3 beside a one-row result set saying 3), and the result set is
 * the more specific of the two, so it wins when there is one. A `fieldNames` of null (the server never described the
 * rows) and an empty one (a real declaration of no columns, which is what a `CREATE TABLE` answers) both answer no
 * columns.
 */
function executeAnswer(
  product: Product,
  result: Omit<TrinoQueryResult, "rows">,
  rows: readonly (readonly unknown[])[],
  measuredMs: number,
): ExecuteAnswer {
  return {
    results: [rowsSource(columnsOf(result), rows, rows.length > 0 ? rows.length : (result.affectedRows ?? 0))],
    warnings: engineWarnings(product, result),
    executionTimeMs: result.stats.elapsedMs ?? measuredMs,
    pageApplied: false,
  };
}

/**
 * The source of an answer whose rows are still to be read, after `first`, the ones read already, none where the first
 * row is a large one that is still to come. `forget` is called once the statement has ended, whichever way. The close
 * reads a statement that `runsWhole` to its end, and ends any other on the cluster, whose count is then not known.
 */
function unreadSource(
  answer: TrinoAnswer,
  first: readonly (readonly unknown[])[],
  runsWhole: boolean,
  forget: () => void,
): ResultSource {
  /** `rows` as a pull is answered them, with the size of the row after them where that is a large one. */
  const batchOf = (rows: readonly (readonly unknown[])[]): RowBatch => ({
    rows,
    done: answer.ended,
    ...(answer.nextRowBytes === undefined ? {} : { nextRowBytes: answer.nextRowBytes }),
  });
  let unread: RowBatch | undefined = batchOf(first);
  let failed = false;
  const warned = answer.warnings.length;

  async function readOn(): Promise<readonly (readonly unknown[])[]> {
    try {
      const rows = await answer.read();
      if (answer.ended) forget();
      return rows;
    } catch (error) {
      failed = true;
      forget();
      throw toThrown(mapTrinoError(error));
    }
  }

  return readerSource(
    columnsOf(answer),
    {
      async read() {
        const held = unread;
        unread = undefined;
        if (held !== undefined) return held;
        let rows = await readOn();
        while (rows.length === 0 && !answer.ended && answer.nextRowBytes === undefined) {
          // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
          rows = await readOn();
        }
        return batchOf(rows);
      },
      async close(): Promise<SourceEnd> {
        unread = undefined;
        // Told by the pull that met it.
        if (failed) return {};
        if (runsWhole) {
          // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
          while (!answer.ended) await readOn();
        } else if (!answer.ended) {
          try {
            await answer.stop();
          } catch (error) {
            throw toThrown(mapTrinoError(error));
          } finally {
            forget();
          }
        }
        const late = answer.warnings.slice(warned).map(({ message }) => ({ message }));
        return {
          ...(answer.ended ? { rowCount: answer.rowCount } : {}),
          ...(late.length === 0 ? {} : { warnings: late }),
        };
      },
    },
    runsWhole ? { runsWhole } : {},
  );
}

/**
 * The editor's statement path: the statement under the call's signal, and, for a run the caller names, its
 * coordinator id recorded as the statement is accepted, so `cancel` can terminate it; the run is forgotten once the
 * statement has ended or failed, which of a large result is when its rows were read or its source was closed.
 *
 * An answer that ends within its first part, `ROW_QUEUE_BYTES` on the wire or `ROW_QUEUE_ROWS`, is answered whole. The
 * rows of a larger one, and of one with a row that is large by itself, are read as Studio asks for them
 * (`unreadSource`), and its time is the one measured here: the coordinator's own is said with the end of each page, so
 * it is not known yet.
 *
 * On a read-only connection (`session.readOnly`) a statement that is not known to only read is refused before it is
 * sent, and any other is read inside a read-only transaction (`ReadOnlyAnswer`).
 *
 * Elsewhere a write is not special-cased. Whether `INSERT`, `UPDATE` or `DELETE` reaches anything depends on the
 * connector, and its refusal already says which ("This connector does not support modifying table rows"), which is more
 * useful than a message invented here.
 */
async function executeEditor(session: TrinoSession, request: ExecuteRequest, ctx: CallContext) {
  const started = performance.now();
  const { statement, runId } = request;
  const forget = (): void => {
    if (runId !== undefined) {
      session.running.delete(runId);
      session.inTransaction.delete(runId);
    }
    session.reading.delete(answer);
  };
  const onQueryStarted = (queryId: string): void => {
    if (runId !== undefined) session.running.set(runId, queryId);
  };
  let answer: TrinoAnswer;
  let readsOnly: boolean;
  if (session.readOnly === undefined) {
    answer = session.transport.start(statement, { signal: ctx.signal, onQueryStarted });
    readsOnly = onlyReads(statement);
  } else {
    const refusal = refuseWrite(statement);
    if (refusal !== undefined) throw new TrinoRefusedBeforeSendError(`${refusal} ${session.readOnly}`);
    const inTransaction = new ReadOnlyAnswer(session.transport, statement, { signal: ctx.signal });
    if (runId !== undefined) session.inTransaction.set(runId, inTransaction);
    answer = inTransaction;
    readsOnly = true;
  }
  if (readsOnly) session.reading.add(answer);
  const rows: (readonly unknown[])[] = [];
  try {
    while (
      !answer.ended &&
      answer.nextRowBytes === undefined &&
      answer.rowBytes < ROW_QUEUE_BYTES &&
      rows.length < ROW_QUEUE_ROWS
    ) {
      // oxlint-disable-next-line no-await-in-loop -- each read answers the rows after the one before.
      for (const row of await answer.read()) rows.push(row);
    }
  } catch (error) {
    forget();
    throw mapTrinoError(error);
  }
  const measuredMs = Math.round(performance.now() - started);
  if (answer.ended) {
    forget();
    return executeAnswer(session.product, answer, rows, measuredMs);
  }
  return {
    results: [unreadSource(answer, rows, !readsOnly, forget)],
    warnings: engineWarnings(session.product, answer),
    executionTimeMs: measuredMs,
    pageApplied: false,
  };
}

/**
 * `work` inside a read-only transaction opened for it, rolled back after it whatever it answered. A rollback that
 * fails after `work` failed leaves `work`'s failure to be reported, since that is what the caller asked about and the
 * server ends an abandoned transaction itself; one that fails after `work` answered is reported.
 */
async function inReadOnlyTransaction<T>(
  transport: TrinoTransport,
  signal: AbortSignal,
  work: (transactionId: string) => Promise<T>,
): Promise<T> {
  const transactionId = await transport.beginReadOnlyTransaction(signal);
  let answer: T;
  try {
    answer = await work(transactionId);
  } catch (error) {
    await transport.rollback(transactionId, AbortSignal.timeout(AGENT_ROLLBACK_TIMEOUT_MS)).catch(() => undefined);
    throw error;
  }
  await transport.rollback(transactionId, AbortSignal.timeout(AGENT_ROLLBACK_TIMEOUT_MS));
  return answer;
}

/**
 * The proof of the access control, each of its statements in a read-only transaction of its own under `signal`, since
 * a refused statement aborts the transaction it ran in (capture 03). Answers the catalogs it proved.
 */
function proveAgentBoundary(transport: TrinoTransport, signal: AbortSignal): Promise<string[]> {
  return proveTrinoAgentBoundary(
    (statement) =>
      inReadOnlyTransaction(transport, signal, (transactionId) =>
        transport.query(statement, { transactionId, signal, maxRowBytes: AGENT_CHECK_MAX_ROW_BYTES }),
      ),
    // The probe's catalog carries a fresh suffix each time, so no catalog anyone made can be the one it names.
    randomBytes(12).toString("hex"),
  );
}

/** Whether the catalog list a statement's transaction read is the one the check proved, in the server's order. */
function sameCatalogs(listed: readonly string[] | null, proven: readonly string[]): boolean {
  return listed !== null && listed.length === proven.length && listed.every((name, at) => name === proven[at]);
}

/**
 * The check, then the statement in a read-only transaction after the catalog list, checked again if the list moved.
 * `progress.sent` turns true as the statement itself goes out, so a deadline met before then is not told as its own.
 */
async function runAgentStatement(
  transport: TrinoTransport,
  statement: string,
  budget: ReadBudget,
  signal: AbortSignal,
  progress: { sent: boolean },
): Promise<TrinoQueryResult> {
  for (let attempt = 1; ; attempt += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each attempt proves the access control again before the statement.
    const proven = await proveAgentBoundary(transport, signal).catch((error: unknown) => {
      if (error instanceof TrinoProfileError || signal.aborted) throw error;
      // The environment's failure, not the statement's: the agent must not offer it to the model as one to repair.
      throw new TrinoConnectionError(
        `The agent read-only execution profile's check of the Trino access control could not be read: ${messageOf(mapTrinoError(error))}`,
      );
    });
    // oxlint-disable-next-line no-await-in-loop -- the statement runs only after the check that covers it.
    const answered = await inReadOnlyTransaction(transport, signal, async (transactionId) => {
      const listed = await transport.query(TRINO_CATALOG_LIST_STATEMENT, { transactionId, signal });
      if (!sameCatalogs(readTrinoCatalogs(listed), proven)) return null;
      progress.sent = true;
      const result = await transport.query(statement, {
        transactionId,
        signal,
        maxRows: budget.maxRows,
        maxRowBytes: budget.maxBytes,
      });
      if (result.endedTransaction) {
        throw new TrinoQueryError(
          "The server's answer ended the read-only transaction the statement ran in, so the answer is not served",
        );
      }
      return result;
    });
    if (answered !== null) return answered;
    if (attempt === AGENT_PROOF_ATTEMPTS) {
      throw new TrinoQueryError(
        "The catalogs this user can see changed between the agent read-only execution profile's check of the access control and the statement, twice in a row, so the statement was not sent. Run it again.",
      );
    }
  }
}

/**
 * An agent call's failure in the package's vocabulary, on its budget: `budgetMs` is the time the call had when it
 * started, which the time refusal names.
 */
function agentFailure(error: unknown, budgetMs: number, signal: AbortSignal, sent: boolean): unknown {
  if (error instanceof TrinoError) return error;
  if (error instanceof TrinoAnswerTooLargeError) {
    const [prefix, unit, kind] =
      error.limit === "rows"
        ? ([ROW_BUDGET_PREFIX, "rows", "row-budget-refusal"] as const)
        : ([BYTE_BUDGET_PREFIX, "bytes", "byte-budget-refusal"] as const);
    return new TrinoError(
      `${prefix}: ${error.seen} ${unit} > ${error.cap} allowed; the answer was not read further and was cancelled on the cluster`,
      kind,
    );
  }
  if (signal.aborted) {
    // The check and the catalog list spend the same budget; a deadline met there never reached the statement.
    const outcome = sent
      ? "; the statement Studio had sent was cancelled on the cluster"
      : " while the access control was checked; the statement was not sent";
    return new TrinoError(`${TIME_BUDGET_PREFIX}: no answer within ${budgetMs}ms${outcome}`, "time-budget-refusal");
  }
  // The server's own refusal of the statement, a table the user may not read included, is the statement's to repair,
  // never a failed sign-in.
  if (error instanceof TrinoTransportError && error.code !== null) return new TrinoQueryError(error.message);
  return mapTrinoError(error);
}

/**
 * The bytes the rows take as the caller receives them keyed by name, as Studio's shared measure counts a result: the
 * UTF-8 length of their JSON, a BigInt counted as its decimal text.
 */
function measureResultBytes(rows: readonly TrinoRow[]): number {
  return Buffer.byteLength(
    JSON.stringify(rows, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)),
  );
}

/**
 * One agent statement under the read-only profile.
 *
 * The boundary is the operator's access control: it must refuse this user every catalog's table functions, since a
 * pass-through function runs its text in the catalog's source under the catalog's own credential, outside Trino's
 * read-only transaction, and it must refuse catalog management. The check proves that before every statement, keeping
 * no verdict between calls (`agent-boundary.ts`), and the statement then runs inside a read-only transaction that first
 * lists the catalogs again: a list that differs from the one the check proved is checked again, once, and a list that
 * keeps changing refuses the statement unsent. The transaction is always rolled back. Only one statement whose first
 * keyword is SELECT or WITH is sent (`trinoAgentStatementRefusal`), anything else refused before anything is sent,
 * because a COMMIT, ROLLBACK or START TRANSACTION would end or nest the transaction and SET SESSION, USE, CALL, EXECUTE
 * and PREPARE are not reads.
 *
 * One deadline, the call's, bounds the check and the statement together; past it the transport stops waiting and
 * cancels the statement on the cluster, which on Trino stops the work. Budgets refuse rather than truncate: the
 * transport stops reading an answer past the row budget or past the byte budget as its rows arrive, and cancels it,
 * and the result is measured against the byte budget again once its rows are keyed by name. Refused outside the
 * profile and for an estimating plan, which the agent does not compose here.
 */
async function executeReadOnly(
  session: TrinoSession,
  statement: string,
  readOnly: ReadOnlyExecute,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  if (!session.readOnlyProfile) throw new TrinoRefusedBeforeSendError(READ_ONLY_PROFILE_REQUIRED);
  if (readOnly.mode !== undefined && readOnly.mode !== "execute") {
    throw new TrinoRefusedBeforeSendError(NO_ESTIMATING_PLAN);
  }
  const fenced = trinoAgentStatementRefusal(statement);
  if (fenced !== null) throw new TrinoRefusedBeforeSendError(fenced);

  const started = performance.now();
  const budgetMs = Math.max(0, ctx.deadline - Date.now());
  const progress = { sent: false };
  let result: TrinoQueryResult;
  try {
    result = await runAgentStatement(session.transport, statement, readOnly.budget, ctx.signal, progress);
  } catch (error) {
    throw agentFailure(error, budgetMs, ctx.signal, progress.sent);
  }
  const bytes = measureResultBytes(result.rows);
  if (bytes > readOnly.budget.maxBytes) {
    throw new TrinoError(
      `${BYTE_BUDGET_PREFIX}: ${bytes} bytes > ${readOnly.budget.maxBytes} allowed`,
      "byte-budget-refusal",
    );
  }
  const names = result.fieldNames ?? [];
  const rows = result.rows.map((row) => names.map((name) => row[name]));
  return executeAnswer(session.product, result, rows, Math.round(performance.now() - started));
}

/**
 * Runs one statement: the agent's read-only path for a read-only execute, the editor's otherwise. The manifest honours
 * no `params`, so Studio sends none and the host answers a caller that brings them.
 */
export async function execute(
  session: TrinoSession,
  request: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  try {
    if (request.readOnly !== undefined) return await executeReadOnly(session, request.statement, request.readOnly, ctx);
    return await executeEditor(session, request, ctx);
  } catch (error) {
    throw toThrown(error);
  }
}

/**
 * Terminates a statement this session started, named by the caller's run id.
 *
 * `false` with nothing sent for a run this session is not running. `true` means the coordinator ACCEPTED the
 * termination - not that the statement had not already finished, which is unknowable: measured, the coordinator answers
 * a cancellation for a finished statement, and even for an id that never existed, with the same silent success. A
 * termination the transport fails answers false: the run was not stopped, which is the whole answer the caller asks
 * for. A statement in a read-only transaction is ended by its own answer (`ReadOnlyAnswer.cancel`), which also knows of
 * one that is on its way, and `false` is then one that is not known to be over. Anything else it throws (a refusal of
 * the egress service, a defect of ours) raises as itself.
 */
export async function cancel(session: TrinoSession, request: CancelRequest, ctx: CallContext): Promise<CancelAnswer> {
  const inTransaction = session.inTransaction.get(request.runId);
  if (inTransaction !== undefined) return { cancelled: await inTransaction.cancel() };
  const queryId = session.running.get(request.runId);
  if (queryId === undefined) return { cancelled: false };
  try {
    await session.transport.cancel(queryId, ctx.signal);
  } catch (error) {
    if (error instanceof TrinoTransportError) return { cancelled: false };
    throw toThrown(error);
  }
  return { cancelled: true };
}

// ============================================================================
// Monitoring
// ============================================================================

/** The session's reads under the call's signal, for the introspection functions, which take a runner. */
function runnerOf(session: TrinoSession, ctx: CallContext): TrinoQueryRunner {
  return { query: (sql, options) => session.transport.query(sql, { signal: ctx.signal, ...options }) };
}

/**
 * The catalog the overview and health read: the connection's `database` field, exactly as a PostgreSQL connection
 * pins one database. A connection that names none is refused with that sentence rather than read across every catalog
 * the cluster has - `jmx.current` alone publishes one table per MBean, so the fan-out is unbounded in practice.
 */
function requireCatalog(session: TrinoSession): string {
  const { catalog, product } = session;
  if (catalog === undefined || catalog === "") {
    throw new TrinoConfigError(
      `This connection pins no ${product.dialect.displayName} catalog, so there is no schema to list. Set the catalog on the connection to list its tables. Set a session schema as well to use unqualified table names in queries and Create Table.`,
    );
  }
  return catalog;
}

/**
 * The tables that published statistics, or the refusal with the reason.
 *
 * An empty list here has four causes and only one of them is a measurement (see `TrinoTableStatsReading`); a scope
 * holding more tables than one pass describes is refused with the number of tables it really holds (#515), rather than
 * cut to the first 25 under a count that reads as the whole.
 */
async function tableStats(session: TrinoSession, ctx: CallContext, schema: string | undefined) {
  const catalog = requireCatalog(session);
  const reading = await readTableStats(
    runnerOf(session, ctx),
    catalog,
    schema === undefined ? {} : { schema },
    session.product.statements,
  );
  if (reading.refusal !== undefined) throw new TrinoQueryError(reading.refusal);
  return reading.tables;
}

/** One panel's answer; the host resolves every limit, and sends only a panel the manifest offers. */
async function readPanel(
  session: TrinoSession,
  request: MonitoringPanelRequest,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  const runner = runnerOf(session, ctx);
  const { statements } = session.product;
  switch (request.panel) {
    case "overview":
      return { overview: await readOverview(runner, requireCatalog(session)) };
    case "performance":
      return { performance: await readPerformanceMetrics(runner, statements) };
    case "slowQueries":
      return { slowQueries: await readSlowQueries(runner, { limit: request.limit }) };
    case "activeSessions":
      return { activeSessions: await readActiveSessions(runner, { limit: request.limit }, statements) };
    case "tables":
      return { tables: await tableStats(session, ctx, request.schema) };
    case "storage":
      return { storage: await readStorageStats(runner, statements) };
    default:
      // No index object exists in any Trino catalog, so the manifest offers no index panel, and Studio's host and the
      // SDK's serve send only a panel the manifest offers (`checkMonitoringPanelRequest`). Another one is a caller that
      // skipped that check, refused as they refuse it, with the SDK's call refusal of the panel rule.
      throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  }
}

/** One monitoring panel. */
export async function panel(
  session: TrinoSession,
  request: MonitoringPanelRequest,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  try {
    return await readPanel(session, request, ctx);
  } catch (error) {
    throw toThrown(mapTrinoError(error));
  }
}

/** The session's health, composed from the reads that have a source. */
export async function health(session: TrinoSession, ctx: CallContext): Promise<HealthInfo> {
  try {
    return await readHealth(runnerOf(session, ctx), requireCatalog(session), session.product.statements);
  } catch (error) {
    throw toThrown(mapTrinoError(error));
  }
}

// ============================================================================
// Maintenance
// ============================================================================

/**
 * One operation, and it is the only one the engine itself can promise.
 *
 * `kill` takes the query id the sessions panel shows. Every other operation is refused with the reason rather than
 * mapped onto the nearest-looking statement: `analyze` exists in the grammar but every connector decides for itself
 * whether it implements it (measured, the memory connector answers `This connector does not support analyze`), and
 * vacuum, reindex, optimize and check all describe storage that belongs to a system Trino only reads.
 *
 * The engine's `NOT_FOUND` for an id that no longer exists is deliberately NOT swallowed here, unlike in `cancel`: a
 * user who typed a query id into a maintenance panel has asked a direct question, and "that statement is not running"
 * is the answer. The container is deliberately ignored: the target of `kill` is a query id rather than an object
 * inside any namespace (#772).
 */
async function runMaintenance(
  session: TrinoSession,
  { operation, target }: MaintenanceRunRequest,
  ctx: CallContext,
): Promise<MaintenanceRunAnswer> {
  const { displayName } = session.product.dialect;
  if (operation !== "kill") {
    throw new TrinoQueryError(
      `${displayName} has no "${operation}" operation. It owns no storage to reclaim and computes no statistics of its own - both belong to the connector behind each catalog - so the only maintenance it can perform is terminating a running statement.`,
    );
  }
  if (session.readOnly !== undefined) {
    throw new TrinoRefusedBeforeSendError(`${refuseAct("kill")} ${session.readOnly}`);
  }
  if (target === undefined || target === "") {
    throw new TrinoQueryError(
      "Terminating a statement needs its query id, which the Sessions panel lists for every statement in flight.",
    );
  }

  const started = performance.now();
  await session.transport.query(trinoKillQuerySql(target, KILL_MESSAGE), { signal: ctx.signal });
  return {
    success: true,
    executionTime: Math.round(performance.now() - started),
    // "Asked the cluster to terminate", not "terminated": the procedure returns as soon as the coordinator has
    // accepted the request, and the target's own exchange is what observes the `ADMINISTRATIVELY_KILLED` failure.
    message: `Asked ${displayName} to terminate ${target}.`,
  };
}

/** One maintenance operation. */
export async function maintenanceRun(
  session: TrinoSession,
  request: MaintenanceRunRequest,
  ctx: CallContext,
): Promise<MaintenanceRunAnswer> {
  try {
    return await runMaintenance(session, request, ctx);
  } catch (error) {
    throw toThrown(mapTrinoError(error));
  }
}

/**
 * The implementation the package's record serves, every session's transport built by `openTransport`: the client
 * protocol over the SDK's text transport in the record (`http-transport.ts`), a scripted coordinator in a test.
 */
export function trinoProviderImpl(openTransport: OpenTrinoTransport): ProviderImpl<TrinoSession> {
  return {
    open: (ctx) => openSession(openTransport, ctx),
    close: closeSession,
    health,
    console: { execute, cancel },
    maintenance: { run: maintenanceRun },
    monitoring: { panel },
    objects: { tree, source, edit },
  };
}
