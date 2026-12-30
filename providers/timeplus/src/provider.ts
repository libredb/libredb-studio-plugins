/**
 * Timeplus Proton's provider record. This module holds the session, each call's time and the one way a failure leaves;
 * what a call asks for is in the module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, and the runs that are
 * out. The server keeps nothing between two requests, so no state of a session is there. A close ends the runs on the
 * server, and then the client.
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
import { cautionsFor } from "./cautions";
import { type Client, createClient, type RequestBounds, type Send } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { type RunSession, runStatement } from "./execute";
import { readHealth, readOverview, readSessions, readSlowQueries, readStorage, readTables } from "./monitoring";
import { countObjects, describeAll, describeOne, kindOf, listDatabases, listObjects } from "./objects";
import { readFacts, type ServerFacts } from "./opening";
import { createRuns } from "./runs";
import { readSource } from "./source";

/** The most one request takes that is not the editor's, whatever its call allows. */
const REQUEST_TIMEOUT_MS = 30_000;

export interface TimeplusSession extends RunSession {
  readonly facts: ServerFacts;
  readonly signsIn: boolean;
}

/** What ends a request of a call: the call's signal, and its time. */
function boundsOf(
  { statementTimeoutMs }: Pick<TimeplusSession, "statementTimeoutMs">,
  { signal, deadline }: Pick<CallContext, "signal" | "deadline">,
): RequestBounds {
  const bound = Math.min(REQUEST_TIMEOUT_MS, statementTimeoutMs ?? REQUEST_TIMEOUT_MS);
  return { signal, timeoutMs: Math.min(bound, deadline - Date.now()) };
}

/** Sends a call's requests within its time. */
const sender =
  (
    session: Pick<TimeplusSession, "client" | "statementTimeoutMs">,
    ctx: Pick<CallContext, "signal" | "deadline">,
  ): Send =>
  (request) =>
    session.client.send(request, boundsOf(session, ctx));

async function open(ctx: OpenContext): Promise<OpenAnswer<TimeplusSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    client = createClient(options, egress);
    const { statementTimeoutMs, policy } = ctx;
    const facts = await readFacts(sender({ client, statementTimeoutMs }, ctx), options.database);
    const readOnly = policy.refuseWrites || policy.readOnly;
    client.use({ level: facts.level, readOnly });
    return {
      handle: {
        client,
        facts,
        level: facts.level,
        readOnly,
        signsIn: options.authorization !== undefined,
        secretForms: options.secretForms,
        runs: createRuns(),
        statementTimeoutMs,
      },
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that is not the editor's, whose answers are bounded together. */
async function call<T>(session: TimeplusSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> {
  try {
    return await work(withinTotal(sender(session, ctx)));
  } catch (error) {
    throw toThrown(error);
  }
}

async function execute(session: TimeplusSession, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const answer = await runStatement(session, request, ctx);
    return { ...answer, executionTimeMs: Math.round(performance.now() - started) };
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(session: TimeplusSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    switch (request.action) {
      case "containers":
        return { containers: request.parent?.length ? [] : await listDatabases(send) };
      case "count":
        return { counts: await countObjects(send, request.container) };
      case "list":
        return { objects: await listObjects(send, request.container, kindOf(request.kind)) };
      case "describe":
        return { detail: await describeOne(send, request.path) };
      case "describeMany":
        return describeAll(send, request.container, kindOf(request.kind), request.limit);
    }
  });
}

function panel(
  session: TimeplusSession,
  request: MonitoringPanelRequest,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  const { facts, secretForms } = session;
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    switch (request.panel) {
      case "overview":
        return { overview: await readOverview(send, facts.version) };
      case "activeSessions":
        return { activeSessions: await readSessions(send, request.limit, secretForms) };
      case "slowQueries":
        return { slowQueries: await readSlowQueries(send, request.limit, secretForms) };
      case "tables":
        return { tables: await readTables(send, request.schema) };
      case "storage":
        return { storage: await readStorage(send) };
      default:
        // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
        throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
    }
  });
}

export function timeplusProviderImpl(): ProviderImpl<TimeplusSession> {
  return {
    open,
    async close({ client, runs }) {
      await runs.endAll();
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (send) => readHealth(send, session.facts.version)),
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
      check: (session, ctx) =>
        call(session, ctx, async () => ({
          cautions: cautionsFor(session.facts, session.signsIn, await session.client.about(boundsOf(session, ctx))),
        })),
    },
  };
}
