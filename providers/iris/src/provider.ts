/**
 * The provider record of InterSystems IRIS. This module holds the session, each call's time and the one way a failure
 * leaves; what a call asks for is in the module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, the marks of its
 * statements and the runs that are out. Each request signs in by itself, so no state of a session is on the server.
 * A close ends the client, which closes the requests that are out.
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
} from "@libredb/provider-sdk/calls";
import { type Ask, asker } from "./ask";
import { checkCautions } from "./cautions";
import { type Client, createClient } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { type RunSession, runStatement } from "./execute";
import { createMarks } from "./marks";
import { readHealth, readOverview, readSessions } from "./monitoring";
import { kindOf, readTree } from "./objects";
import { factsOf, type ServerFacts } from "./opening";
import { isLoopbackHost } from "./plaintext";
import { createRuns } from "./runs";
import { readSource } from "./source";

/** The most one request takes that is not the editor's, whatever its call allows. */
const REQUEST_TIMEOUT_MS = 30_000;
const OPEN_TIMEOUT_MS = 10_000;

export interface IrisSession extends RunSession {
  readonly facts: ServerFacts;
  readonly namespace: string;
  /** Whether the password reaches another machine without TLS or a tunnel. */
  readonly inTheClear: boolean;
}

/** The time a request of a call has. */
function boundsOf(
  { signal, deadline }: Pick<CallContext, "signal" | "deadline">,
  most: number,
): () => { readonly signal: AbortSignal; readonly timeoutMs: number } {
  return () => ({ signal, timeoutMs: Math.min(most, deadline - Date.now()) });
}

async function open(ctx: OpenContext): Promise<OpenAnswer<IrisSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    const { namespace, origin, tls } = options;
    client = createClient(options, egress);
    const { statementTimeoutMs, policy } = ctx;
    const facts = factsOf(await client.root(boundsOf(ctx, OPEN_TIMEOUT_MS)()), namespace);
    return {
      handle: {
        client,
        facts,
        namespace,
        inTheClear: tls === null && ctx.tunnelFarEnd === undefined && !isLoopbackHost(origin.host),
        readOnly: policy.refuseWrites || policy.readOnly,
        runs: createRuns(),
        marks: createMarks(),
        statementTimeoutMs,
      },
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

const timeOf = ({ statementTimeoutMs }: IrisSession): number =>
  Math.min(REQUEST_TIMEOUT_MS, statementTimeoutMs ?? REQUEST_TIMEOUT_MS);

/** Does the work of a call that is not the editor's. */
async function call<T>(session: IrisSession, ctx: CallContext, work: (ask: Ask) => Promise<T>): Promise<T> {
  try {
    return await work(asker(session.client, boundsOf(ctx, timeOf(session))));
  } catch (error) {
    throw toThrown(error);
  }
}

async function execute(session: IrisSession, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const answer = await runStatement(session, request, ctx);
    return { ...answer, executionTimeMs: Math.round(performance.now() - started) };
  } catch (error) {
    throw toThrown(error);
  }
}

function panel(
  session: IrisSession,
  request: MonitoringPanelRequest,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  const { facts, namespace } = session;
  return call<MonitoringPanelAnswer>(session, ctx, async (ask) => {
    if (request.panel === "overview") return { overview: await readOverview(ask, facts, namespace) };
    if (request.panel === "activeSessions") {
      return { activeSessions: await readSessions(ask, namespace, request.limit) };
    }
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function irisProviderImpl(): ProviderImpl<IrisSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) =>
      call(session, ctx, () => {
        const bounds = boundsOf(ctx, timeOf(session));
        return readHealth(async () => factsOf(await session.client.root(bounds()), session.namespace));
      }),
    console: {
      execute,
      cancel: async ({ runs }, { runId }, ctx) => ({ cancelled: await runs.cancel(runId, ctx.deadline) }),
    },
    objects: {
      tree: (session, request, ctx) => call(session, ctx, (ask) => readTree(ask, session.namespace, request)),
      source: (session, { path, kind }, ctx) => call(session, ctx, (ask) => readSource(ask, path, kindOf(kind))),
    },
    monitoring: { panel },
    testConnection: {
      check: (session, ctx) => call(session, ctx, async (ask) => ({ cautions: await checkCautions(ask, session) })),
    },
  };
}
