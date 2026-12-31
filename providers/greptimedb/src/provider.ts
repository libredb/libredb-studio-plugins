/**
 * GreptimeDB's provider record. This module holds the session, each call's time and the one way a failure leaves; what
 * a call asks for is in the module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, and the runs that are
 * out. The server keeps nothing between two requests, so no state of a session is there. A close ends the client,
 * which stops the requests that are out and those that wait for a place.
 *
 * A request ends at the earliest of its own bound, the connection's statement timeout and the call's deadline. How a
 * statement of the editor ends is in stop.ts.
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
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import { withinTotal } from "./answer-total";
import { checkCautions } from "./cautions";
import { type Client, createClient, type Send } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { type RunSession, runStatement } from "./execute";
import { readHealth, readOverview, readTables } from "./monitoring";
import { countObjects, describeAll, describeOne, kindOf, listDatabases, listObjects } from "./objects";
import { readVersion } from "./opening";
import { createRuns } from "./runs";
import { readSource } from "./source";

/** The most one request takes that is not the editor's, whatever its call allows. */
const REQUEST_TIMEOUT_MS = 30_000;

export interface GreptimedbSession extends RunSession {
  readonly version: string;
  readonly database: string;
  readonly isSignedIn: boolean;
}

/** Sends a call's requests within its time. */
function sender(
  { client, statementTimeoutMs }: Pick<GreptimedbSession, "client" | "statementTimeoutMs">,
  { signal, deadline }: Pick<CallContext, "signal" | "deadline">,
): Send {
  const bound = Math.min(REQUEST_TIMEOUT_MS, statementTimeoutMs ?? REQUEST_TIMEOUT_MS);
  return (request) => client.send(request, { signal, timeoutMs: Math.min(bound, deadline - Date.now()) });
}

async function open(ctx: OpenContext): Promise<OpenAnswer<GreptimedbSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    client = createClient(options, egress);
    const { statementTimeoutMs, policy } = ctx;
    const version = await readVersion(sender({ client, statementTimeoutMs }, ctx));
    const { database, secretForms, authorization } = options;
    return {
      handle: {
        ...{ client, version, database, secretForms, statementTimeoutMs },
        isSignedIn: authorization !== undefined,
        readOnly: policy.refuseWrites || policy.readOnly,
        runs: createRuns(),
      },
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that is not the editor's, whose answers are bounded together. */
async function call<T>(session: GreptimedbSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> {
  try {
    return await work(withinTotal(sender(session, ctx)));
  } catch (error) {
    throw toThrown(error);
  }
}

async function execute(session: GreptimedbSession, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const answer = await runStatement(session, request, ctx);
    return { ...answer, executionTimeMs: Math.round(performance.now() - started) };
  } catch (error) {
    throw toThrown(error);
  }
}

/** The database a container of the tree is. */
const databaseOf = ([name = ""]: readonly string[]): string => name;

function tree(session: GreptimedbSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    switch (request.action) {
      case "containers":
        return { containers: await listDatabases(send, session.database) };
      case "count":
        return { counts: await countObjects(send, databaseOf(request.container)) };
      case "list":
        return { objects: await listObjects(send, databaseOf(request.container), kindOf(request.kind)) };
      case "describe":
        return { detail: await describeOne(send, request.path, kindOf(request.kind)) };
      case "describeMany":
        return describeAll(send, databaseOf(request.container), {
          kind: request.kind === "view" ? "view" : "table",
          limit: request.limit,
        });
    }
  });
}

function panel(
  session: GreptimedbSession,
  request: MonitoringPanelRequest,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    if (request.panel === "overview") return { overview: await readOverview(send, session.version) };
    if (request.panel === "tables") return { tables: await readTables(send) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function greptimedbProviderImpl(): ProviderImpl<GreptimedbSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (send) => readHealth(send, session.version)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }, ctx) => ({ cancelled: await runs.cancel(runId, ctx.deadline) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) => call(session, ctx, (send) => readSource(send, path, kindOf(kind))),
    },
    monitoring: { panel },
    testConnection: {
      check: (session, ctx) => call(session, ctx, async (send) => ({ cautions: await checkCautions(send, session) })),
    },
  };
}
