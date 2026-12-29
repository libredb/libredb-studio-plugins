/**
 * QuestDB's provider record. This module holds the session, each call's time and the one way a failure leaves; what a
 * call asks for is in the module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, and the runs that are
 * out. QuestDB keeps nothing between two requests, so no state of a session is on the server. A close ends the client,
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
import { listFunctions } from "./functions";
import { readHealth, readOverview, readSessions, readTables } from "./monitoring";
import { countObjects, describeAll, describeOne, kindOf, listObjects } from "./objects";
import { readSettings, type ServerSettings } from "./opening";
import { createRuns } from "./runs";
import { readSource } from "./source";

/** The most one request takes that is not the editor's, whatever its call allows. */
const REQUEST_TIMEOUT_MS = 30_000;

export interface QuestdbSession extends RunSession {
  readonly settings: ServerSettings;
}

/** Sends a call's requests within its time. */
function sender(
  { client, statementTimeoutMs }: Pick<QuestdbSession, "client" | "statementTimeoutMs">,
  { signal, deadline }: Pick<CallContext, "signal" | "deadline">,
): Send {
  const bound = Math.min(REQUEST_TIMEOUT_MS, statementTimeoutMs ?? REQUEST_TIMEOUT_MS);
  return (request) => client.send(request, { signal, timeoutMs: Math.min(bound, deadline - Date.now()) });
}

/** The server's functions, asked for once. Only an answer is kept, so a run that is stopped spoils no other. */
function functionNames(): RunSession["functions"] {
  let listed: readonly string[] | undefined;
  return async (send) => {
    listed ??= await listFunctions(send);
    return listed;
  };
}

async function open(ctx: OpenContext): Promise<OpenAnswer<QuestdbSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    client = createClient(options, egress);
    const { statementTimeoutMs, policy } = ctx;
    const settings = await readSettings(sender({ client, statementTimeoutMs }, ctx));
    return {
      handle: {
        client,
        settings,
        secretForms: options.secretForms,
        readOnly: policy.refuseWrites || policy.readOnly,
        runs: createRuns(),
        functions: functionNames(),
        statementTimeoutMs,
      },
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that is not the editor's, whose answers are bounded together. */
async function call<T>(session: QuestdbSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> {
  try {
    return await work(withinTotal(sender(session, ctx)));
  } catch (error) {
    throw toThrown(error);
  }
}

async function execute(session: QuestdbSession, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const answer = await runStatement(session, request, ctx);
    return { ...answer, executionTimeMs: Math.round(performance.now() - started) };
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(session: QuestdbSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    switch (request.action) {
      case "containers":
        return { containers: [] };
      case "count":
        return { counts: await countObjects(send) };
      case "list":
        return { objects: await listObjects(send, kindOf(request.kind)) };
      case "describe":
        return { detail: await describeOne(send, request.path) };
      case "describeMany":
        return describeAll(send, { kind: kindOf(request.kind), limit: request.limit });
    }
  });
}

function panel(
  session: QuestdbSession,
  request: MonitoringPanelRequest,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    if (request.panel === "overview") return { overview: await readOverview(send, session.settings.version) };
    if (request.panel === "activeSessions") return { activeSessions: await readSessions(send, request.limit) };
    if (request.panel === "tables") return { tables: await readTables(send) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function questdbProviderImpl(): ProviderImpl<QuestdbSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (send) => readHealth(send, session.settings.version)),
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
