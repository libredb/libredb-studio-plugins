/**
 * Exasol's provider record: statements over the server's WebSocket, the tree, sources and panels, and what the server
 * says of itself. This module holds the connection, each call's time and the one way a failure leaves; what a
 * call asks for is in the module of its name.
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
import { connectionError, SESSION_CLOSED, stopped, ExasolError, toThrown } from "./errors";
import { runStatement } from "./execute";
import { readHealth, readOverview, readSessions, readStorage, readTables } from "./monitoring";
import { countObjects, describeAll, describeOne, listContainers, listObjects } from "./objects";
import { type Read, readerOf } from "./reads";
import { createRuns, type Runs } from "./runs";
import { openSession, type Purpose, type Session } from "./session";
import { readSource } from "./source";

/** The most a call takes that is not the editor's, whatever it is allowed. */
const CALL_TIMEOUT_MS = 30_000;

export interface ExasolConnection {
  readonly options: ConnectionOptions;
  /** The server's release as the sign-in answered it, or an empty text. */
  readonly release: string;
  /** The connection's own read-only mode, or a read-only open of Studio's. */
  readonly readOnly: boolean;
  readonly runs: Runs;
  readonly statementTimeoutMs: number | undefined;
  /** Aborts as the connection is closed. */
  readonly closing: AbortController;
}

type Opened = Pick<ExasolConnection, "options" | "closing" | "statementTimeoutMs">;

/** Opens a session that ends with the connection at the latest. */
async function open(
  { options, closing }: Pick<Opened, "options" | "closing">,
  purpose: Purpose,
  { socketEgress }: Pick<CallContext, "socketEgress">,
  signal: AbortSignal,
): Promise<Session> {
  const session = await openSession(options, purpose, socketEgress, AbortSignal.any([signal, closing.signal]));
  const onClose = (): void => session.end(stopped(closing.signal));
  closing.signal.addEventListener("abort", onClose, { once: true });
  if (closing.signal.aborted) onClose();
  return {
    ...session,
    end(reason) {
      closing.signal.removeEventListener("abort", onClose);
      session.end(reason);
    },
  };
}

/** Does the work of a call that is not the editor's on one session, within the call's time. */
async function onSession<T>(
  opened: Opened,
  ctx: CallContext,
  work: (read: Read, session: Session) => Promise<T>,
): Promise<T> {
  const over = new AbortController();
  const most = Math.min(CALL_TIMEOUT_MS, opened.statementTimeoutMs ?? CALL_TIMEOUT_MS, ctx.deadline - Date.now());
  const time = setTimeout(
    () => over.abort(new ExasolError("timeout", "The server did not answer within the time of the call.")),
    Math.max(0, most),
  );
  const signal = AbortSignal.any([ctx.signal, over.signal]);
  let session: Session | undefined;
  const onAbort = (): void => session?.end(stopped(signal));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    session = await open(opened, "own", ctx, signal);
    if (signal.aborted) onAbort();
    return await work(readerOf(session), session);
  } catch (error) {
    throw toThrown(error);
  } finally {
    clearTimeout(time);
    signal.removeEventListener("abort", onAbort);
    session?.end(connectionError(SESSION_CLOSED));
  }
}

async function openConnection(ctx: OpenContext): Promise<OpenAnswer<ExasolConnection>> {
  try {
    const { statementTimeoutMs, policy } = ctx;
    const options = readConnectionOptions(ctx);
    const closing = new AbortController();
    const release = await onSession(
      { options, closing, statementTimeoutMs },
      ctx,
      async (_, session) => session.release,
    );
    const readOnly = policy.refuseWrites || policy.readOnly;
    return { handle: { options, release, readOnly, runs: createRuns(), statementTimeoutMs, closing } };
  } catch (error) {
    throw toThrown(error);
  }
}

/** A result whose later rows fail as a call does. */
function thrownFrom(source: ResultSource, statement: string): ResultSource {
  return Object.freeze({
    ...source,
    next: (limit: Parameters<ResultSource["next"]>[0]) =>
      source.next(limit).catch((error: unknown) => {
        throw toThrown(error, statement);
      }),
  });
}

async function execute(
  connection: ExasolConnection,
  request: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  const { runs, readOnly, release, statementTimeoutMs } = connection;
  try {
    const answer = await runStatement({
      open: (signal) => open(connection, readOnly ? "reads" : "writes", ctx, signal),
      runs,
      readOnly,
      release,
      statementTimeoutMs,
      request,
      ctx,
    });
    return {
      ...answer,
      results: answer.results.map((source) => thrownFrom(source, request.statement)),
      executionTimeMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw toThrown(error, request.statement);
  }
}

function tree(connection: ExasolConnection, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return onSession<TreeAnswer>(connection, ctx, async (read) => {
    switch (request.action) {
      case "containers":
        return listContainers(read, connection.options.schema);
      case "count":
        return { counts: await countObjects(read, request.container) };
      case "list":
        return { objects: await listObjects(read, request.container, request.kind) };
      case "describe":
        return { detail: await describeOne(read, request.path, request.kind) };
      case "describeMany":
        return describeAll(read, request);
    }
  });
}

function panel(
  connection: ExasolConnection,
  request: MonitoringPanelRequest,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  return onSession<MonitoringPanelAnswer>(connection, ctx, async (read) => {
    switch (request.panel) {
      case "overview":
        return { overview: await readOverview(read, connection.release || "N/A") };
      case "activeSessions":
        return { activeSessions: await readSessions(read, request.limit) };
      case "tables":
        return { tables: await readTables(read, request.schema) };
      case "storage":
        return { storage: await readStorage(read) };
      default:
        // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
        throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
    }
  });
}

export function exasolProviderImpl(): ProviderImpl<ExasolConnection> {
  return {
    open: openConnection,
    async close({ closing }) {
      closing.abort(connectionError(SESSION_CLOSED));
    },
    health: (connection, ctx) => onSession(connection, ctx, (read) => readHealth(read, connection.options.secretForms)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: await runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (connection, { path, kind }, ctx) => onSession(connection, ctx, (read) => readSource(read, path, kind)),
    },
    monitoring: { panel },
    testConnection: {
      check: (connection, ctx) =>
        onSession(connection, ctx, async (read) => ({ cautions: await cautionsOf(read, connection) })),
    },
  };
}
