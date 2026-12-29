/**
 * Athena's provider record: the user's statements, the catalog's tree, and what the API states of the workgroup. This
 * module holds the session, each call's time and the one way a failure leaves; what a call asks for is in the module of
 * its name.
 *
 * Only `console.execute` runs a query, and only the user's own. Every other call reads what Athena or its catalog holds.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, the runs that are out
 * and what was last read of the workgroup and of the data sources. A close stops the statements that are out and
 * waits a bounded time for their ends; the client closes behind the last of them.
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
import { withinTotal } from "./answer-total";
import { type Client, createClient, type Send } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { runStatement, type StatementSession } from "./execute";
import { readActiveSessions, readHealth, readOverview, readSlowQueries } from "./monitoring";
import { countObjects, describeAll, describeOne, listContainers, listObjects, type TreeScope } from "./objects";
import { END_WAIT_MS, Runs } from "./runs";
import { readSource } from "./table-source";
import { within } from "./wait";
import { readWorkgroup, workgroupCautions } from "./workgroup";

export interface AthenaSession extends StatementSession {
  readonly catalogTypes: Map<string, string>;
}

/** Sends a call's requests within its time. */
const sender =
  (client: Client, { signal, deadline }: CallContext): Send =>
  (request) =>
    client.send(request, { signal, deadline });

async function open(ctx: OpenContext): Promise<OpenAnswer<AthenaSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    client = createClient(options, egress);
    const { workgroup: name, outputLocation, database, secretForms } = options;
    const { statementTimeoutMs, policy, tls } = ctx;
    // The first signed request, so a wrong key, clock or Region is refused here.
    const settings = await readWorkgroup(sender(client, ctx), name, secretForms);
    return {
      handle: {
        client,
        runs: new Runs(),
        readOnly: policy.refuseWrites || policy.readOnly,
        workgroup: { name, settings, stale: false },
        outputLocation,
        database,
        secretForms,
        statementTimeoutMs,
        catalogTypes: new Map(),
      },
      ...(settings?.engine === undefined ? {} : { serverVersion: settings.engine }),
      ...(tls?.mode === "require" ? { cautions: [{ id: "unverified-tls" }] } : {}),
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

async function close({ runs, client }: AthenaSession): Promise<void> {
  const ended = runs.close().finally(() => client.close());
  await within(END_WAIT_MS, ended);
}

/** Does the work of a call that runs no statement, whose answers are bounded together. */
async function call<T>({ client }: AthenaSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> {
  try {
    return await work(withinTotal(sender(client, ctx)));
  } catch (error) {
    throw toThrown(error);
  }
}

/** A result whose later pages fail as a call does. */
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
  session: AthenaSession,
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

const scopeOf = ({ workgroup, database, catalogTypes }: AthenaSession, send: Send): TreeScope => ({
  send,
  workgroup: workgroup.name,
  database,
  catalogTypes,
});

function tree(session: AthenaSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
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

function panel(
  session: AthenaSession,
  { panel: name, limit }: { readonly panel: string; readonly limit?: number },
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    const { workgroup, secretForms } = session;
    const scope = { send, workgroup, secretForms };
    if (name === "overview") return { overview: await readOverview(scope) };
    if (name === "slowQueries") return { slowQueries: await readSlowQueries(scope, limit) };
    if (name === "activeSessions") return { activeSessions: await readActiveSessions(scope, limit) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function athenaProviderImpl(): ProviderImpl<AthenaSession> {
  return {
    open,
    close,
    health: (session, ctx) =>
      call(session, ctx, (send) =>
        readHealth({ send, workgroup: session.workgroup, secretForms: session.secretForms }),
      ),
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
      check: async ({ workgroup, outputLocation }) => ({ cautions: workgroupCautions(workgroup, outputLocation) }),
    },
  };
}
