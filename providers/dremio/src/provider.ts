/**
 * Dremio's provider record: the user's statements, the tree of its catalog, and what the server says of itself. This
 * module holds the session, each call's time and the one way a failure leaves; what a call asks for is in the module of
 * its name.
 *
 * Only `console.execute` runs a statement, and only the user's own.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, and the runs that are
 * out. A close stops the statements that are out and waits a bounded time for their ends; the login ends and the client
 * closes behind the last of them.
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
  type ResultSource,
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import type { HttpOrigin } from "@libredb/provider-sdk/net";
import { withinTotal } from "./answer-total";
import { cautionsOf } from "./cautions";
import { type Client, createClient } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { runStatement, type StatementSession } from "./execute";
import { readHealth, readOverview } from "./monitoring";
import { countObjects, describeAll, describeOne, listContainers, listObjects, type TreeScope } from "./objects";
import { openServer, readInfo } from "./opening";
import { Runs } from "./runs";
import { readSource } from "./table-source";
import { within } from "./wait";

export type DremioSession = StatementSession;

/** What a test puts in place of the address a connection names; the published record takes none. */
export interface Replacements {
  readonly origin?: HttpOrigin;
}

async function open(ctx: OpenContext, { origin }: Replacements): Promise<OpenAnswer<DremioSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const read = readConnectionOptions(ctx);
    const options = origin === undefined ? read : { ...read, origin, tls: null };
    const { statementTimeoutMs, policy, signal, deadline } = ctx;
    client = createClient({ options, egress });
    // The first request that carries the credential, so a wrong one is refused here.
    const { version } = await openServer(client, { signal, deadline });
    return {
      handle: {
        client,
        runs: new Runs(),
        readOnly: policy.refuseWrites || policy.readOnly,
        version,
        context: options.context,
        statementTimeoutMs,
      },
      ...(version === undefined ? {} : { serverVersion: `Dremio ${version}` }),
    };
  } catch (error) {
    await client?.close();
    throw toThrown(error);
  }
}

async function close({ runs, client }: DremioSession): Promise<void> {
  const ended = async (): Promise<void> => {
    try {
      await runs.close();
    } finally {
      await client.close();
    }
  };
  await within(runs.times.endMs, ended());
}

/** Does the work of a call that runs no statement, whose answers are bounded together. */
async function call<T>(
  { client, context }: DremioSession,
  { signal, deadline }: CallContext,
  work: (scope: TreeScope) => Promise<T>,
): Promise<T> {
  try {
    return await work({ send: withinTotal((request) => client.send(request, { signal, deadline })), context });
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
  session: DremioSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const answer = await runStatement({ session, statement, page, runId, ctx });
    return {
      ...answer,
      results: answer.results.map(thrownFrom),
      executionTimeMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(session: DremioSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (scope) => {
    switch (request.action) {
      case "containers":
        return { containers: await listContainers(scope, request.parent) };
      case "count":
        return { counts: await countObjects(scope, request.container) };
      case "list":
        return { objects: await listObjects(scope, request.container, request.kind) };
      case "describe":
        return { detail: await describeOne(scope, request.path) };
      case "describeMany":
        return describeAll(scope, request.container, request.kind, request.limit);
    }
  });
}

function panel(
  session: DremioSession,
  { panel: name }: { readonly panel: string },
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (scope) => {
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    if (name !== "overview") throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
    return { overview: await readOverview(scope, readInfo(session.client, ctx)) };
  });
}

export function dremioProviderImpl(replacements: Replacements = {}): ProviderImpl<DremioSession> {
  return {
    open: (ctx) => open(ctx, replacements),
    close,
    health: (session, ctx) => call(session, ctx, (scope) => readHealth(scope, session.version)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: await runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) => call(session, ctx, (scope) => readSource(scope, path, kind)),
    },
    monitoring: { panel },
    testConnection: {
      check: async ({ version, readOnly }) => ({ cautions: cautionsOf(version, readOnly) }),
    },
  };
}
