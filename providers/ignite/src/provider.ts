/**
 * Ignite's provider record: statements over the protocol of its thin clients, the tree, sources and panels, and what the
 * server says of itself. This module holds the connection, each call's time and the one way a failure leaves; what a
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
import { countObjects, describeAll, describeOne, isAnswer, listContainers, listObjects } from "./catalog";
import { cautionsOf, type ServerFacts } from "./cautions";
import { type ConnectionOptions, readConnectionOptions } from "./connection-options";
import { callOver, connectionError, IgniteError, SESSION_CLOSED, stopped, toThrown } from "./errors";
import { runStatement } from "./execute";
import type { Engine } from "./functions";
import { readHealth, readOverview, readSessions, readStorage, readVersion } from "./monitoring";
import { nameValue } from "./names";
import { type Read, readerOf, readOne } from "./reads";
import { isInactive, schemaMissing } from "./refusals";
import { createRuns, type Runs } from "./runs";
import { openSession, type Session } from "./session";
import { readSource } from "./source";

/** The most a call takes that is not the editor's, whatever it is allowed. */
const CALL_TIMEOUT_MS = 30_000;

export interface IgniteConnection {
  readonly options: ConnectionOptions;
  readonly facts: ServerFacts;
  /** The connection's own read-only mode, or a read-only open of Studio's. */
  readonly readOnly: boolean;
  readonly runs: Runs;
  readonly statementTimeoutMs: number | undefined;
  /** Aborts as the connection is closed. */
  readonly closing: AbortController;
}

type Opened = Pick<IgniteConnection, "options" | "closing" | "statementTimeoutMs">;

/** Opens a session that ends with the connection at the latest. */
async function open(
  { options, closing }: Pick<Opened, "options" | "closing">,
  { socketEgress }: Pick<CallContext, "socketEgress">,
  signal: AbortSignal,
): Promise<Session> {
  const session = await openSession(options, socketEgress, AbortSignal.any([signal, closing.signal]));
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

/**
 * Does the work of a call that is not the editor's on one session, within the call's time. Its statements name the
 * schema of everything they read, and one engine takes none at all on a connection whose schema it does not have.
 */
async function onSession<T>(
  opened: Opened,
  ctx: CallContext,
  work: (read: Read, session: Session) => Promise<T>,
): Promise<T> {
  const over = new AbortController();
  const most = Math.min(CALL_TIMEOUT_MS, opened.statementTimeoutMs ?? CALL_TIMEOUT_MS, ctx.deadline - Date.now());
  const time = setTimeout(() => over.abort(callOver()), Math.max(0, most));
  const signal = AbortSignal.any([ctx.signal, over.signal]);
  let session: Session | undefined;
  const onAbort = (): void => session?.end(stopped(signal));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const { options, closing } = opened;
    session = await open({ options: { ...options, schema: undefined }, closing }, ctx, signal);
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

/** What the server says of itself, and that the connection's schema is there. */
async function factsOf(read: Read, session: Session, { schema, signIn }: ConnectionOptions): Promise<ServerFacts> {
  try {
    const version = await readVersion(read, session.node);
    if (schema !== undefined) {
      const named = `SELECT SCHEMA_NAME FROM SYS.SCHEMAS WHERE SCHEMA_NAME = ${nameValue(schema)}`;
      if ((await readOne(read, named)) === undefined) throw new IgniteError("config", schemaMissing(schema));
    }
    const engine = await engineIn(read);
    const signInOff = signIn !== undefined && (await isSignInOff(read));
    return { version, engine, active: true, signInOff };
  } catch (error) {
    // Such a cluster takes connections and carries out nothing, so there is nothing more to learn from it.
    if (isInactive(error)) return { version: undefined, active: false, signInOff: false };
    throw error;
  }
}

/** The engine this node reads a statement with that names none, or undefined where it does not say. */
async function engineIn(read: Read): Promise<Engine | undefined> {
  try {
    const engine = await readOne(read, "SELECT QUERY_ENGINE()");
    return engine === "h2" || engine === "calcite" ? engine : undefined;
  } catch (error) {
    if (isAnswer(error)) return undefined;
    throw error;
  }
}

/** Whether the server says that it checks no user; a server that does not say so is taken as one that does. */
async function isSignInOff(read: Read): Promise<boolean> {
  try {
    return (
      (await readOne(read, `SELECT "VALUE" FROM SYS.CONFIGURATION WHERE NAME = 'AuthenticationEnabled'`)) === "false"
    );
  } catch (error) {
    if (isAnswer(error)) return false;
    throw error;
  }
}

async function openConnection(ctx: OpenContext): Promise<OpenAnswer<IgniteConnection>> {
  try {
    const { statementTimeoutMs, policy } = ctx;
    const options = readConnectionOptions(ctx);
    const closing = new AbortController();
    const facts = await onSession({ options, closing, statementTimeoutMs }, ctx, (read, session) =>
      factsOf(read, session, options),
    );
    const readOnly = policy.refuseWrites || policy.readOnly;
    return { handle: { options, facts, readOnly, runs: createRuns(), statementTimeoutMs, closing } };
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

async function execute(
  connection: IgniteConnection,
  request: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  const { runs, readOnly, facts, statementTimeoutMs } = connection;
  try {
    const answer = await runStatement({
      open: (signal) => open(connection, ctx, signal),
      runs,
      readOnly,
      version: facts.version,
      engine: facts.engine,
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

function tree(connection: IgniteConnection, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  const { facts } = connection;
  return onSession<TreeAnswer>(connection, ctx, async (read) => {
    switch (request.action) {
      case "containers":
        return listContainers(read, connection.options.schema);
      case "count":
        return { counts: await countObjects(read, request.container) };
      case "list":
        return { objects: await listObjects(read, request.container, request.kind) };
      case "describe":
        return { detail: await describeOne(read, request.path, request.kind, facts.version) };
      case "describeMany":
        return describeAll(read, request, facts.version);
    }
  });
}

function panel(
  connection: IgniteConnection,
  request: MonitoringPanelRequest,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  return onSession<MonitoringPanelAnswer>(connection, ctx, async (read, { node }) => {
    switch (request.panel) {
      case "overview":
        return { overview: await readOverview(read, node) };
      case "activeSessions":
        return { activeSessions: await readSessions(read, request.limit) };
      case "storage":
        return { storage: await readStorage(read) };
      default:
        // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
        throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
    }
  });
}

export function igniteProviderImpl(): ProviderImpl<IgniteConnection> {
  return {
    open: openConnection,
    async close({ closing }) {
      closing.abort(connectionError(SESSION_CLOSED));
    },
    health: (connection, ctx) => onSession(connection, ctx, (read, { node }) => readHealth(read, node)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: await runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (connection, { path, kind }, ctx) =>
        onSession(connection, ctx, (read) => readSource(read, path, kind, connection.facts.version)),
    },
    monitoring: { panel },
    testConnection: {
      check: async ({ options, facts }) => ({ cautions: cautionsOf(options.signIn, facts) }),
    },
  };
}
