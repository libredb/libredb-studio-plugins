/**
 * The record of both engines: the user's statements, the catalog's tree, and what Spanner states of itself. This module
 * holds the connection, each call's time and the one way a failure leaves; what a call asks for is in the module of its
 * name.
 *
 * Only `console.execute` runs a text of the user's. Every other call reads, in the server's own read-only transaction.
 */
import {
  type CallContext,
  CallRefusalError,
  type ExecuteAnswer,
  type ExecuteRequest,
  type MonitoringPanelAnswer,
  type OpenAnswer,
  type OpenContext,
  type ProviderImpl,
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import { cautionsOf } from "./cautions";
import type { GoogleTarget } from "./client";
import { type ConnectionOptions, readConnectionOptions } from "./connection-options";
import { egressLookupSource } from "./egress";
import { toThrown } from "./errors";
import { runStatement, type StatementSession } from "./execute";
import { secretsOf } from "./google-credentials";
import { createTokenSource, type TokenSourceInput } from "./google-token-source";
import { type Monitored, readActive, readHealth, readOverview, readSlow } from "./monitoring";
import {
  countObjects,
  describeAll,
  describeOne,
  listContainers,
  listObjects,
  readSource,
  type TreeScope,
} from "./objects";
import { checkDialect } from "./opening";
import type { ReadScope } from "./reads";
import { END_WAIT_MS, Runs } from "./runs";
import { createSecrets } from "./secrets";
import { Sessions } from "./sessions";

/** What the answers of one call of the package's own may become. */
const MAX_OWN_BYTES = 134_217_728;
const HEALTH_MS = 5_000;

export interface SpannerSession extends StatementSession, Monitored {
  readonly access: ConnectionOptions["access"];
}

/**
 * What the package's own tests replace: Google's two addresses, and the pace of the waits between two tries. The
 * package's entry gives none, and no field of a connection and no variable of the environment does.
 */
export interface Replaced {
  readonly google?: GoogleTarget & { readonly createTransport?: TokenSourceInput["createTransport"] };
  readonly pace?: number;
}

const timeOf = ({ signal, deadline }: Pick<CallContext, "signal" | "deadline">) => ({ signal, deadline });

const scopeOf = ({ client, sessions, budgetFor }: StatementSession, ctx: CallContext): ReadScope => ({
  client,
  sessions,
  time: timeOf(ctx),
  budget: budgetFor(MAX_OWN_BYTES),
});

const treeOf = (session: SpannerSession, ctx: CallContext): TreeScope => ({
  ...scopeOf(session, ctx),
  dialect: session.dialect,
  databaseName: session.databaseName,
});

async function close({ runs, sessions, client }: SpannerSession): Promise<void> {
  const started = Date.now();
  const ended = runs.close();
  // What nothing runs in goes at once: a run that does not end in time would leave no time for it.
  await sessions.close(END_WAIT_MS);
  await ended;
  await sessions.close(Math.max(0, END_WAIT_MS - (Date.now() - started)));
  client.close();
}

function opener({ google, pace = 1 }: Replaced) {
  return async (ctx: OpenContext): Promise<OpenAnswer<SpannerSession>> => {
    let session: SpannerSession | undefined;
    try {
      const { access, dialect, database, databaseName, role } = readConnectionOptions(ctx.engine, ctx.connection);
      const lookup = egressLookupSource(ctx.socketEgress);
      const secrets = createSecrets(access.kind === "google" ? secretsOf(access.credentials) : []);
      const [, , , instance = ""] = databaseName.split("/");
      const { openSpannerClient, ResultBudget } = await import("./wire");
      const isEmulator = access.kind === "emulator";
      const quotaProject =
        access.kind === "google" && access.credentials.type === "authorized_user"
          ? access.credentials.quotaProjectId
          : undefined;
      const client = openSpannerClient({
        access: isEmulator
          ? access
          : {
              kind: "google",
              tokens: createTokenSource({
                credentials: access.credentials,
                lookup,
                secrets,
                ...(google?.createTransport === undefined ? {} : { createTransport: google.createTransport }),
              }),
              ...(quotaProject === undefined ? {} : { quotaProject }),
              ...(google === undefined ? {} : { target: google }),
            },
        databaseName,
        lookup,
        spoken: { emulator: isEmulator, instance, database, secrets },
      });
      session = {
        client,
        sessions: new Sessions({ client, databaseName, role }),
        runs: new Runs(),
        access,
        dialect,
        database,
        databaseName,
        isEmulator,
        readOnly: ctx.policy.refuseWrites || ctx.policy.readOnly,
        statementTimeoutMs: ctx.statementTimeoutMs,
        budgetFor: (bytes, refusal) => new ResultBudget(undefined, bytes, refusal),
        pace,
      };
      await checkDialect({ ...scopeOf(session, ctx) }, dialect);
      return { handle: session };
    } catch (error) {
      if (session !== undefined) await close(session);
      throw toThrown(error);
    }
  };
}

/** Does the work of a call, its failure told as the contract's. */
async function told<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toThrown(error);
  }
}

async function execute(session: SpannerSession, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  const started = performance.now();
  return told(async () => {
    const answer = await runStatement(session, request, ctx);
    return {
      ...answer,
      results: answer.results.map((source) =>
        Object.freeze({
          ...source,
          next: (limit: Parameters<typeof source.next>[0]) => told(() => source.next(limit)),
        }),
      ),
      executionTimeMs: Math.round(performance.now() - started),
    };
  });
}

function tree(session: SpannerSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return told(async (): Promise<TreeAnswer> => {
    const scope = treeOf(session, ctx);
    switch (request.action) {
      case "containers":
        return { containers: await listContainers(scope, request.parent) };
      case "count":
        return { counts: await countObjects(scope, request.container) };
      case "list":
        return { objects: await listObjects(scope, request.container, request.kind) };
      case "describe":
        return { detail: await describeOne(scope, request.path, request.kind) };
      case "describeMany":
        return describeAll(scope, request.container, request.kind, request.limit);
    }
  });
}

function panel(
  session: SpannerSession,
  { panel: name, limit }: { readonly panel: string; readonly limit?: number },
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  return told(async (): Promise<MonitoringPanelAnswer> => {
    const scope = scopeOf(session, ctx);
    if (name === "overview") return { overview: await readOverview(scope, session) };
    if (name === "activeSessions") return { activeSessions: await readActive(scope, session, limit) };
    if (name === "slowQueries") return { slowQueries: await readSlow(scope, limit) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function spannerProviderImpl(replaced: Replaced = {}): ProviderImpl<SpannerSession> {
  return {
    open: opener(replaced),
    close,
    health: (session, ctx) =>
      told(() => {
        const deadline = Math.min(ctx.deadline, Date.now() + HEALTH_MS);
        return readHealth({ ...scopeOf(session, ctx), time: { signal: ctx.signal, deadline } }, session);
      }),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: await runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) => told(() => readSource(treeOf(session, ctx), path, kind)),
    },
    monitoring: { panel },
    testConnection: {
      check: async ({ access, readOnly }) => ({ cautions: cautionsOf(access, readOnly) }),
    },
  };
}
