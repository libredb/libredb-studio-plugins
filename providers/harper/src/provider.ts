/**
 * Harper's provider record. This module holds the session, each call's time and the one way a failure leaves; what a
 * call asks for is in the module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, and the runs that are
 * out. Harper keeps nothing between two requests, so no state of a session is on the server. A close ends the client,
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
import { readHealth, readOverview, readTables } from "./monitoring";
import { countObjects, describeMany, describeOne, listContainers, listObjects, requireKind } from "./objects";
import { isBefore54, readFacts, type ServerFacts } from "./opening";
import { createRuns } from "./runs";
import { readSource } from "./source";

/** The most one request takes that is not the editor's, whatever its call allows, and the most an open takes. */
const REQUEST_TIMEOUT_MS = 30_000;
const OPEN_TIMEOUT_MS = 10_000;

export interface HarperSession extends RunSession {
  readonly facts: ServerFacts;
}

/** Sends a call's requests within its time. */
function sender(
  { client, statementTimeoutMs }: Pick<HarperSession, "client" | "statementTimeoutMs">,
  { signal, deadline }: Pick<CallContext, "signal" | "deadline">,
  most = REQUEST_TIMEOUT_MS,
): Send {
  const bound = Math.min(most, statementTimeoutMs ?? most);
  return (request) => client.send(request, { signal, timeoutMs: Math.min(bound, deadline - Date.now()) });
}

async function open(ctx: OpenContext): Promise<OpenAnswer<HarperSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    const { statementTimeoutMs, policy } = ctx;
    // The requests of an open share its time.
    const deadline = Math.min(ctx.deadline, Date.now() + OPEN_TIMEOUT_MS);
    const readOnly = policy.refuseWrites || policy.readOnly;
    client = createClient(options, egress, readOnly);
    const facts = await readFacts(
      sender({ client, statementTimeoutMs }, { ...ctx, deadline }, OPEN_TIMEOUT_MS),
      readOnly,
    );
    return {
      handle: {
        client,
        facts,
        readOnly,
        lowers: readOnly && facts.superUser,
        isBefore54: isBefore54(facts),
        runs: createRuns(),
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
const call = <T>(session: HarperSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> =>
  thrown(() => work(sender(session, ctx)));

/** Does `work` and answers how many milliseconds it took. */
async function timed<T>(work: () => Promise<T>): Promise<readonly [T, number]> {
  const started = performance.now();
  const done = await thrown(work);
  return [done, Math.round(performance.now() - started)];
}

function tree(session: HarperSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    switch (request.action) {
      case "containers":
        return { containers: await listContainers(send) };
      case "count":
        return { counts: await countObjects(send, request.container) };
      case "list":
        requireKind(request.kind);
        return { objects: await listObjects(send, request.container) };
      case "describe":
        requireKind(request.kind);
        return { detail: await describeOne(send, request.path) };
      case "describeMany":
        requireKind(request.kind);
        return describeMany(send, request.container, request.limit);
    }
  });
}

function panel(
  session: HarperSession,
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

export function harperProviderImpl(): ProviderImpl<HarperSession> {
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
      source: (session, { path, kind }, ctx) =>
        call(session, ctx, (send) => {
          requireKind(kind);
          return readSource(send, path, kind);
        }),
    },
    monitoring: { panel },
    testConnection: {
      check: (session, ctx) => call(session, ctx, async (send) => ({ cautions: await checkCautions(send, session) })),
    },
  };
}
