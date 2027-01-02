/**
 * The provider record: the types and predicates of the tree, the editor's queries, the panels and the health of a
 * server. This module holds the session, each call's time and the one way a failure leaves; what a call asks for is in
 * the module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, and the runs that are
 * out. A close ends the client, which stops the requests that are out and those that wait for a socket.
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
import { checkCautions } from "./cautions";
import { createClient } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { runStatement, type RunSession } from "./execute";
import { readHealth, readOverview, type Reads, readTables } from "./monitoring";
import { countObjects, describeObject, describeObjects, type Kind, listObjects } from "./objects";
import { createRuns } from "./runs";
import { askTrial } from "./schema";
import { createStop } from "./stop";

/** The most an open takes, whatever its call allows. */
const OPEN_TIMEOUT_MS = 10_000;
/** The most the requests of any other call of the package's own take together. */
const CALL_TIMEOUT_MS = 30_000;

export interface DgraphSession extends RunSession {
  /** The namespace the connection signs in to. */
  readonly namespace: number;
}

/** Does the work of a call within `mostMs`, whose failure leaves as the SDK's. */
async function call<T>(
  { client, statementTimeoutMs = CALL_TIMEOUT_MS }: DgraphSession,
  ctx: CallContext,
  work: (reads: Reads) => Promise<T>,
  mostMs = CALL_TIMEOUT_MS,
): Promise<T> {
  const stop = createStop(ctx, Math.min(mostMs, statementTimeoutMs));
  try {
    return await work({
      read: (text) => client.data(text, stop),
      ask: (route) => client.ask({ route }, stop),
      filtered: client.filtered,
    });
  } catch (error) {
    throw toThrown(error);
  } finally {
    stop.over();
  }
}

/** The session of a connection, which has sent nothing yet. */
function sessionOf(ctx: OpenContext): DgraphSession {
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    return {
      client: createClient(options, egress),
      runs: createRuns(),
      namespace: options.signIn.by === "user" ? options.signIn.namespace : 0,
      statementTimeoutMs: ctx.statementTimeoutMs,
    };
  } catch (error) {
    throw toThrown(error);
  }
}

async function open(ctx: OpenContext): Promise<OpenAnswer<DgraphSession>> {
  const handle = sessionOf(ctx);
  try {
    await call(handle, ctx, ({ read }) => askTrial(read), OPEN_TIMEOUT_MS);
  } catch (error) {
    handle.client.close();
    throw error;
  }
  return { handle };
}

async function execute(session: DgraphSession, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const answer = await runStatement(session, request, ctx);
    return { ...answer, executionTimeMs: Math.round(performance.now() - started) };
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(session: DgraphSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async ({ read }) => {
    switch (request.action) {
      case "containers":
        return { containers: [] };
      case "count":
        return { counts: await countObjects(read) };
      case "list":
        return { objects: await listObjects(read, request.kind as Kind) };
      case "describe":
        return { detail: await describeObject(read, request.path, request.kind as Kind) };
      case "describeMany":
        return describeObjects(read, request.kind as Kind, request.limit);
    }
  });
}

function panel(session: DgraphSession, name: string, ctx: CallContext): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (reads) => {
    if (name === "overview") return { overview: await readOverview(reads) };
    if (name === "tables") return { tables: await readTables(reads, session.namespace) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function dgraphProviderImpl(): ProviderImpl<DgraphSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, readHealth),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: { tree },
    monitoring: { panel: (session, request, ctx) => panel(session, request.panel, ctx) },
    testConnection: {
      check: (session, ctx) => call(session, ctx, async (reads) => ({ cautions: await checkCautions(reads) })),
    },
  };
}
