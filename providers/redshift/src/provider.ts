/**
 * The provider record of Amazon Redshift, over the server's own wire protocol. This module holds the connection, the
 * gate in front of every statement and the one way a failure leaves; what a call does is in the module of its name.
 */
import type {
  CallContext,
  ExecuteAnswer,
  ExecuteRequest,
  OpenAnswer,
  OpenContext,
  ProviderImpl,
} from "@libredb/provider-sdk/calls";
import { ask, CALL_MAX_BYTES } from "./ask";
import { readConnectionOptions } from "./connection-options";
import { MalformedError, refusedBeforeSend, toThrown } from "./errors";
import { readHealth, readPanel } from "./monitoring";
import { type Catalog, readSource, readTree } from "./objects";
import { refuseWrite } from "./read-only";
import { Run } from "./run";
import { quoted } from "./server-failure";
import { Session } from "./session";
import { Sessions } from "./sessions";
import { checkStatement, factsOf } from "./statement";

export interface RedshiftConnection {
  readonly sessions: Sessions;
  /** The database the connection is in. */
  readonly database: string;
  /** The statements the server is not through with, and the ones among them Studio gave a name. */
  readonly runs: Set<Run>;
  readonly named: Map<string, Run>;
  /** Why writes are refused, on a read-only connection. */
  readonly readOnly: string | undefined;
}

function readOnlySentence({ policy, seedId }: OpenContext): string | undefined {
  if (policy.refuseWrites) {
    return seedId === undefined
      ? "This connection is read-only: turn off Read-only in its settings to write."
      : "This connection is read-only (set in the operator's seed file).";
  }
  return policy.readOnly ? "This run opens the connection read-only (agent execution profile)." : undefined;
}

const MAX_VERSION_CHARACTERS = 200;

/** The server's own version, without the one of the server it descends from. */
function versionOf(text: string): string {
  return /\bRedshift ([^\s,]{1,200})/.exec(text)?.[1] ?? text.slice(0, MAX_VERSION_CHARACTERS);
}

function cautionsOf(ctx: OpenContext, version: string): NonNullable<OpenAnswer<RedshiftConnection>["cautions"]> {
  return [
    ...(ctx.tls?.mode === "require" ? [{ id: "unverified-tls" }] : []),
    ...(version.includes("Redshift") ? [] : [{ id: "not-redshift" }]),
  ];
}

async function open(ctx: OpenContext): Promise<OpenAnswer<RedshiftConnection>> {
  try {
    const endpoint = readConnectionOptions(ctx);
    const { signal, socketEgress } = ctx;
    const session = await Session.open(endpoint, socketEgress, signal);
    try {
      const { rows } = await ask(
        { session, signal, budget: { left: CALL_MAX_BYTES } },
        { text: "SELECT version(), current_user, current_database()", most: 1, tooMany: "The server answered twice." },
      );
      const [version, user, database] = (rows[0] ?? []).map((cell) => (typeof cell === "string" ? cell : ""));
      if (version === undefined || user === undefined || database === undefined) throw new MalformedError();
      const cautions = cautionsOf(ctx, version);
      return {
        handle: {
          sessions: new Sessions(endpoint, socketEgress, session),
          database,
          runs: new Set(),
          named: new Map(),
          readOnly: readOnlySentence(ctx),
        },
        serverVersion: versionOf(quoted(version, session.forms)),
        engineUser: quoted(user, session.forms),
        ...(cautions.length > 0 ? { cautions } : {}),
      };
    } catch (error) {
      session.destroy();
      throw error;
    }
  } catch (error) {
    throw toThrown(error);
  }
}

async function close({ runs, sessions }: RedshiftConnection): Promise<void> {
  await Promise.all(Array.from(runs, (run) => run.cancel()));
  await sessions.close();
}

async function execute(
  { sessions, runs, named, readOnly }: RedshiftConnection,
  { statement, scope, runId, page }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  try {
    checkStatement(statement);
    const refusal = readOnly === undefined ? undefined : refuseWrite(statement);
    if (refusal !== undefined) throw refusedBeforeSend(`${refusal} ${readOnly}`);
    if (runId !== undefined && named.has(runId)) {
      throw refusedBeforeSend("A statement of this name is already running on this connection.");
    }
  } catch (error) {
    throw toThrown(error);
  }
  const run: Run = new Run(sessions, scope, ctx, readOnly !== undefined, () => {
    runs.delete(run);
    if (runId !== undefined) named.delete(runId);
  });
  runs.add(run);
  if (runId !== undefined) named.set(runId, run);
  return run.execute(statement, factsOf(statement), page);
}

/** Runs a read of the catalog on its connection. */
async function catalog<T>(
  { sessions, database }: RedshiftConnection,
  { signal: caller }: CallContext,
  read: (catalog: Catalog) => Promise<T>,
): Promise<T> {
  try {
    return await sessions.catalog(caller, (session, signal) =>
      read({ session, signal, database, budget: { left: CALL_MAX_BYTES } }),
    );
  } catch (error) {
    throw toThrown(error);
  }
}

export function redshiftProviderImpl(): ProviderImpl<RedshiftConnection> {
  return {
    open,
    close,
    health: (connection, ctx) => catalog(connection, ctx, readHealth),
    console: {
      execute,
      cancel: async ({ named }, { runId }) => ({ cancelled: (await named.get(runId)?.cancel()) === true }),
      async endScope({ runs, sessions }, { scope }) {
        await Promise.all([...runs].filter((run) => run.scope === scope).map((run) => run.cancel()));
        return { openTransaction: (await sessions.endScope(scope)) ? "rolled-back" : "none" };
      },
    },
    objects: {
      tree: (connection, request, ctx) => catalog(connection, ctx, (on) => readTree(on, request)),
      source: (connection, { path, kind }, ctx) => catalog(connection, ctx, (on) => readSource(on, path, kind)),
    },
    monitoring: {
      panel: (connection, request, ctx) => catalog(connection, ctx, (on) => readPanel(on, request)),
    },
  };
}
