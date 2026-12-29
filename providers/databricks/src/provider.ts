/**
 * Databricks' provider record: the user's statements, Unity Catalog's tree, and what the API states of the warehouse.
 * This module holds the session, each call's time and the one way a failure leaves; what a call asks for is in the
 * module of its name.
 *
 * Only `console.execute` runs a statement, and only the user's own, so nothing else starts a warehouse.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, and the runs that are
 * out. A close stops the statements that are out and waits a bounded time for their ends; the client closes behind the
 * last of them.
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
import { type Client, createClient, type Send } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { runStatement, type StatementSession } from "./execute";
import { readActiveSessions, readHealth, readOverview, readSlowQueries, versionOf } from "./monitoring";
import { countObjects, describeAll, describeOne, listContainers, listObjects, type TreeScope } from "./objects";
import { openWarehouse, type WarehouseState } from "./opening";
import { END_WAIT_MS, Runs } from "./runs";
import { readSource } from "./table-source";
import { within } from "./wait";

export interface DatabricksSession extends StatementSession {
  /** The warehouse as the open read it. */
  readonly opened: WarehouseState | undefined;
}

/** What a test puts in place of the address a connection names; the published record takes none. */
export interface Replacements {
  readonly origin?: HttpOrigin;
}

/** Sends a call's requests within its time. */
const sender =
  (client: Client, { signal, deadline }: CallContext): Send =>
  (request) =>
    client.send(request, { signal, deadline });

async function open(ctx: OpenContext, { origin }: Replacements): Promise<OpenAnswer<DatabricksSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const read = readConnectionOptions(ctx);
    const options = origin === undefined ? read : { ...read, origin, tls: null };
    const { warehouseId, catalog, schema, signIn } = options;
    const { statementTimeoutMs, policy } = ctx;
    const readOnly = policy.refuseWrites || policy.readOnly;
    client = createClient({ options, readOnly, egress });
    // The first request that carries the token, so a wrong one is refused here.
    const opened = await openWarehouse(sender(client, ctx), warehouseId, client.secretForms());
    return {
      handle: {
        client,
        runs: new Runs(),
        readOnly,
        isPrincipal: signIn.kind === "oauth",
        warehouseId,
        catalog,
        schema,
        statementTimeoutMs,
        opened,
      },
      ...(opened === undefined ? {} : { serverVersion: versionOf(opened) }),
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

async function close({ runs, client }: DatabricksSession): Promise<void> {
  const ended = runs.close().finally(() => client.close());
  await within(END_WAIT_MS, ended);
}

/** Does the work of a call that runs no statement, whose answers are bounded together. */
async function call<T>({ client }: DatabricksSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> {
  try {
    return await work(withinTotal(sender(client, ctx)));
  } catch (error) {
    throw toThrown(error);
  }
}

/** A result whose later chunks fail as a call does. */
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
  session: DatabricksSession,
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

const scopeOf = ({ catalog, schema }: DatabricksSession, send: Send): TreeScope => ({ send, catalog, schema });

function tree(session: DatabricksSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    const scope = scopeOf(session, send);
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

const monitored = ({ client, warehouseId }: DatabricksSession, send: Send) => ({
  send,
  warehouseId,
  secretForms: client.secretForms(),
});

function panel(
  session: DatabricksSession,
  { panel: name, limit }: { readonly panel: string; readonly limit?: number },
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    const scope = monitored(session, send);
    if (name === "overview") return { overview: await readOverview(scope) };
    if (name === "slowQueries") return { slowQueries: await readSlowQueries(scope, limit) };
    if (name === "activeSessions") return { activeSessions: await readActiveSessions(scope, limit) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function databricksProviderImpl(replacements: Replacements = {}): ProviderImpl<DatabricksSession> {
  return {
    open: (ctx) => open(ctx, replacements),
    close,
    health: (session, ctx) => call(session, ctx, (send) => readHealth(monitored(session, send))),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: await runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) =>
        call(session, ctx, (send) => readSource(scopeOf(session, send), path, kind)),
    },
    monitoring: { panel },
    testConnection: {
      check: async ({ opened, readOnly, isPrincipal }) => ({
        cautions: cautionsOf({ state: opened, readOnly, signIn: isPrincipal ? "oauth" : "token" }),
      }),
    },
  };
}
