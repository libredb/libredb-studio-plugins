/**
 * rqlite's provider record. This module holds the session, each call's time and the one way a failure leaves; what a
 * call asks for is in the module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, and the runs that are
 * out. rqlite keeps nothing between two requests, so no state of a session is on the server. A close ends the client,
 * which stops the requests that are out and those that wait for a place.
 *
 * A request ends at the earliest of its own bound, the connection's statement timeout and the call's deadline. How a
 * statement of the editor ends is in execute.ts.
 */
import {
  type CallContext,
  CallRefusalError,
  type ExecuteAnswer,
  type MonitoringPanelAnswer,
  type MonitoringPanelRequest,
  type OpenAnswer,
  type OpenContext,
  type ProviderImpl,
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import { checkCautions } from "./cautions";
import { type Client, createClient, type Send } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { type RunSession, runStatement } from "./execute";
import { listUnknown } from "./functions";
import { runMaintenance } from "./maintenance";
import { readHealth, readOverview, readTables } from "./monitoring";
import { countObjects, describeAll, describeOne, kindOf, listObjects } from "./objects";
import { readFacts, type ServerFacts } from "./opening";
import { createRuns } from "./runs";
import { readSource } from "./source";

/** The most one request takes that is not the editor's, whatever its call allows, and the most an open takes. */
const REQUEST_TIMEOUT_MS = 30_000;
const OPEN_TIMEOUT_MS = 10_000;

export interface RqliteSession extends RunSession {
  readonly facts: ServerFacts;
  /** Whether the connection gives a user and a password. */
  readonly signsIn: boolean;
}

/** Sends a call's requests within its time. */
function sender(
  { client, statementTimeoutMs }: Pick<RqliteSession, "client" | "statementTimeoutMs">,
  { signal, deadline }: Pick<CallContext, "signal" | "deadline">,
  most = REQUEST_TIMEOUT_MS,
): Send {
  const bound = Math.min(most, statementTimeoutMs ?? most);
  return (request) => client.send(request, { signal, timeoutMs: Math.min(bound, deadline - Date.now()) });
}

/** The functions this package does not know, asked for once. Only an answer is kept, so a stopped run spoils no other. */
function unknownFunctions(): RunSession["unknownFunctions"] {
  let listed: ReadonlySet<string> | undefined;
  return async (send) => {
    listed ??= await listUnknown(send);
    return listed;
  };
}

async function open(ctx: OpenContext): Promise<OpenAnswer<RqliteSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    const { statementTimeoutMs, policy } = ctx;
    const readOnly = policy.refuseWrites || policy.readOnly;
    client = createClient(options, egress, readOnly);
    const facts = await readFacts(sender({ client, statementTimeoutMs }, ctx, OPEN_TIMEOUT_MS));
    return {
      handle: {
        client,
        facts,
        readOnly,
        signsIn: options.authorization !== undefined,
        runs: createRuns(),
        unknownFunctions: unknownFunctions(),
        statementTimeoutMs,
      },
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call, and throws its failure as the host reads one. */
async function thrown<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toThrown(error);
  }
}

/** Does the work of a call that runs no statement of the user's. */
const call = <T>(session: RqliteSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> =>
  thrown(() => work(sender(session, ctx)));

/** Does `work` and answers how many milliseconds it took. */
async function timed<T>(work: () => Promise<T>): Promise<readonly [T, number]> {
  const started = performance.now();
  const done = await thrown(work);
  return [done, Math.round(performance.now() - started)];
}

function tree(session: RqliteSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    switch (request.action) {
      case "containers":
        return { containers: [] };
      case "count":
        return { counts: await countObjects(send) };
      case "list":
        return { objects: await listObjects(send, kindOf(request.kind)) };
      case "describe":
        return { detail: await describeOne(send, request.path, kindOf(request.kind)) };
      case "describeMany":
        return describeAll(send, { kind: kindOf(request.kind), limit: request.limit });
    }
  });
}

function panel(
  session: RqliteSession,
  request: MonitoringPanelRequest,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    if (request.panel === "overview") return { overview: await readOverview(send, session.facts) };
    if (request.panel === "tables") return { tables: await readTables(send) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function rqliteProviderImpl(): ProviderImpl<RqliteSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (send) => readHealth(send, session.facts)),
    console: {
      async execute(session, request, ctx): Promise<ExecuteAnswer> {
        const [answer, executionTimeMs] = await timed(() => runStatement(session, request, ctx));
        return { ...answer, executionTimeMs };
      },
      cancel: async ({ runs }, { runId }, ctx) => ({ cancelled: await runs.cancel(runId, ctx.deadline) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) => call(session, ctx, (send) => readSource(send, path, kindOf(kind))),
    },
    maintenance: {
      async run(session, request, ctx) {
        const [answer, executionTime] = await timed(() => runMaintenance(session, request, ctx));
        return { ...answer, executionTime };
      },
    },
    monitoring: { panel },
    testConnection: {
      check: (session, ctx) => call(session, ctx, async (send) => ({ cautions: await checkCautions(send, session) })),
    },
  };
}
