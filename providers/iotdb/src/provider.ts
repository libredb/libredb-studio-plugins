/**
 * IoTDB's provider record for both of its models: statements over the native protocol, the tree, sources and panels,
 * and what the server says of itself. This module holds the connection, each call's time and the one way a failure
 * leaves; what a call asks for is in the module of its name.
 *
 * A connection holds no socket between calls. Each run has a session of its own, and so has each other call, whose
 * statements go one after another. A close ends the sessions that are open.
 */
import {
  type CallContext,
  CallRefusalError,
  type ExecuteAnswer,
  type ExecuteRequest,
  type MonitoringPanelAnswer,
  type MonitoringPanelRequest,
  type OpenAnswer,
  type OpenContext,
  type ProviderImpl,
  type ResultSource,
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import { cautionsOf } from "./cautions";
import { type ConnectionOptions, readConnectionOptions } from "./connection-options";
import { configError, connectionError, IotdbError, SESSION_CLOSED, stopped, toThrown } from "./errors";
import { runStatement } from "./execute";
import { readHealth, readOverview, readSessions, readStorage, readVersion } from "./monitoring";
import { containerOf, describeAll, describeOne, type ObjectTree, readSource, recordsOf } from "./objects";
import { type Reader, readerOf } from "./reads";
import { noTableModel } from "./refusals";
import { createRuns, type Runs } from "./runs";
import { openSession, precisionNamed, type Session } from "./session";
import { shownSentence } from "./shown";
import { tableTree } from "./table-objects";
import { deviceTree } from "./tree-objects";
import type { Precision } from "./values";

/** The most a call takes that is not the editor's, whatever it is allowed. */
const CALL_TIMEOUT_MS = 30_000;
const MAX_DATABASES = 10_000;
const MAX_VARIABLES = 1_000;

export interface IotdbConnection {
  readonly options: ConnectionOptions;
  readonly tree: ObjectTree;
  /** The version as numbers with points between, or undefined for a text that is none. */
  readonly version: string | undefined;
  /** The unit of the server's times. */
  readonly precision: Precision;
  /** The connection's own read-only mode, or a read-only open of Studio's. */
  readonly readOnly: boolean;
  readonly runs: Runs;
  readonly statementTimeoutMs: number | undefined;
  /** Aborts as the connection is closed. */
  readonly closing: AbortController;
}

type Opened = Pick<IotdbConnection, "options" | "closing" | "statementTimeoutMs"> & {
  readonly precision?: Precision;
};

/**
 * Opens a session that ends with the connection at the latest. A server of the 1.3 line takes the table model without a
 * word and answers in the tree model; it is known by the unit of its times, which it does not state.
 */
async function open(
  { options, closing }: Pick<Opened, "options" | "closing">,
  { socketEgress }: Pick<CallContext, "socketEgress">,
  signal: AbortSignal,
): Promise<Session> {
  const session = await openSession(options, socketEgress, AbortSignal.any([signal, closing.signal]));
  const onClose = (): void => session.end(stopped(closing.signal));
  closing.signal.addEventListener("abort", onClose, { once: true });
  if (closing.signal.aborted) onClose();
  const end: Session["end"] = (reason, head) => {
    closing.signal.removeEventListener("abort", onClose);
    session.end(reason, head);
  };
  if (options.dialect === "table" && session.precision === undefined) {
    const onAbort = (): void => end(stopped(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    try {
      throw noTableModel((await readVersion(readerOf(session, "ms", CALL_TIMEOUT_MS))).version);
    } finally {
      signal.removeEventListener("abort", onAbort);
      end(connectionError(SESSION_CLOSED));
    }
  }
  return { ...session, end };
}

/** Does the work of a call that is not the editor's on one session, within the call's time. */
async function onSession<T>(
  opened: Opened,
  ctx: CallContext,
  work: (read: Reader, session: Session) => Promise<T>,
): Promise<T> {
  const over = new AbortController();
  const allowed = Math.min(CALL_TIMEOUT_MS, opened.statementTimeoutMs ?? CALL_TIMEOUT_MS, ctx.deadline - Date.now());
  const most = Math.max(1, Math.floor(allowed));
  const time = setTimeout(
    () => over.abort(new IotdbError("timeout", "The server did not answer within the time of the call.")),
    most,
  );
  const signal = AbortSignal.any([ctx.signal, over.signal]);
  let session: Session | undefined;
  const onAbort = (): void => session?.end(stopped(signal));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    session = await open(opened, ctx, signal);
    if (signal.aborted) onAbort();
    return await work(readerOf(session, session.precision ?? opened.precision ?? "ms", most), session);
  } catch (error) {
    throw toThrown(error);
  } finally {
    clearTimeout(time);
    signal.removeEventListener("abort", onAbort);
    session?.end(connectionError(SESSION_CLOSED));
  }
}

/** The unit of a server's times that states none at the sign-in. */
async function readPrecision(read: Reader): Promise<Precision> {
  const variables = recordsOf(await read.whole("SHOW VARIABLES", MAX_VARIABLES));
  return precisionNamed(variables.find(({ Variable: name }) => name === "TimestampPrecision")?.Value);
}

/** Refuses a Database the server does not have, which a session opens with all the same. */
async function checkDatabase(read: Reader, database: string | undefined): Promise<void> {
  if (database === undefined) return;
  const names = recordsOf(await read.whole("SHOW DATABASES", MAX_DATABASES)).map(({ Database: name }) => name);
  if (names.includes(database.toLowerCase())) return;
  throw configError(shownSentence(`The database ${database} does not exist, or this user may not see it.`));
}

async function openConnection(ctx: OpenContext): Promise<OpenAnswer<IotdbConnection>> {
  try {
    const { statementTimeoutMs, policy } = ctx;
    const options = readConnectionOptions(ctx);
    const closing = new AbortController();
    const found = await onSession({ options, closing, statementTimeoutMs }, ctx, async (read, session) => {
      const { version } = await readVersion(read);
      await checkDatabase(read, options.database);
      return { version, precision: session.precision ?? (await readPrecision(read)) };
    });
    return {
      handle: {
        ...found,
        options,
        tree: options.dialect === "tree" ? deviceTree(options.branch) : tableTree(options.database),
        readOnly: policy.refuseWrites || policy.readOnly,
        runs: createRuns(),
        statementTimeoutMs,
        closing,
      },
    };
  } catch (error) {
    throw toThrown(error);
  }
}

/** A result whose later rows fail as a call does. */
function thrownFrom(source: ResultSource): ResultSource {
  return Object.freeze({
    ...source,
    next: (limit: Parameters<ResultSource["next"]>[0]) =>
      source.next(limit).catch((error: unknown) => {
        throw toThrown(error);
      }),
  });
}

async function execute(connection: IotdbConnection, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  const started = performance.now();
  const { options, runs, readOnly, version, precision, statementTimeoutMs } = connection;
  try {
    const answer = await runStatement({
      // A stop needs no database, and the connection's own may be the one the statement drops.
      open: (signal, second) =>
        open(
          second === undefined ? connection : { ...connection, options: { ...options, database: undefined } },
          ctx,
          signal,
        ),
      runs,
      dialect: options.dialect,
      readOnly,
      version,
      precision,
      statementTimeoutMs,
      request,
      ctx,
    });
    return {
      ...answer,
      results: answer.results.map(thrownFrom),
      executionTimeMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(connection: IotdbConnection, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  const { tree: objects } = connection;
  return onSession<TreeAnswer>(connection, ctx, async (read) => {
    switch (request.action) {
      case "containers":
        return objects.containers(read);
      case "count":
        return { counts: await objects.count(read, containerOf(request.container)) };
      case "list":
        return { objects: await objects.list(read, containerOf(request.container), request.kind) };
      case "describe":
        return { detail: await describeOne(objects, read, request.path) };
      case "describeMany":
        return describeAll(objects, read, request);
    }
  });
}

function panel(
  connection: IotdbConnection,
  request: MonitoringPanelRequest,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  const { dialect } = connection.options;
  return onSession<MonitoringPanelAnswer>(connection, ctx, async (read) => {
    switch (request.panel) {
      case "overview":
        return { overview: await readOverview(read, dialect, connection.version) };
      case "activeSessions":
        return { activeSessions: await readSessions(read, request.limit) };
      case "storage":
        return { storage: await readStorage(read, dialect) };
      default:
        // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
        throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
    }
  });
}

export function iotdbProviderImpl(): ProviderImpl<IotdbConnection> {
  return {
    open: openConnection,
    async close({ closing }) {
      closing.abort(connectionError(SESSION_CLOSED));
    },
    health: (connection, ctx) => onSession(connection, ctx, readHealth),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: await runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (connection, { path, kind }, ctx) =>
        onSession(connection, ctx, (read) => readSource(connection.tree, read, path, kind)),
    },
    monitoring: { panel },
    testConnection: {
      check: async ({ options, version }) => ({ cautions: cautionsOf(options, version) }),
    },
  };
}
