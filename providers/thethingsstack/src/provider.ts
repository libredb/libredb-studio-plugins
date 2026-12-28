/**
 * The Things Stack's provider record: a read-only browser of the applications, end devices and gateways an API key can
 * see, over the server's HTTP API. This module holds the session, each call's time and the one way a failure leaves;
 * what a call reads is in the module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, and who the key is. The
 * open sends one request, which proves the key and names its owner and rights. A close ends the client, which stops the
 * reads that are out and those that wait for a socket.
 *
 * A request ends at the earliest of its own bound, the connection's statement timeout and the call's deadline, and
 * with the call, the session or a cancel.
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
  rowsSource,
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import type { AuthInfo } from "./auth-info";
import { checkCautions } from "./cautions";
import { type Client, createClient, type RequestBounds } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { readHealth, readOverview } from "./monitoring";
import { countObjects, listContainers, listObjects } from "./objects";
import { runRead } from "./read";
import { createRuns, type Runs } from "./runs";
import { readSource } from "./source";
import type { Surface } from "./surface";

/** The most one request takes, whatever its call allows. */
const REQUEST_TIMEOUT_MS = 10_000;

export interface ThethingsstackSession {
  readonly client: Client;
  readonly key: AuthInfo;
  readonly runs: Runs;
  readonly statementTimeoutMs: number | undefined;
}

function boundsOf(ctx: CallContext, statementTimeoutMs: number | undefined, signal: AbortSignal): RequestBounds {
  const timeoutMs = Math.min(REQUEST_TIMEOUT_MS, statementTimeoutMs ?? REQUEST_TIMEOUT_MS, ctx.deadline - Date.now());
  return { signal, timeoutMs };
}

async function open(ctx: OpenContext): Promise<OpenAnswer<ThethingsstackSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    client = createClient(readConnectionOptions(ctx), egress);
    const { statementTimeoutMs } = ctx;
    const key = await client.authInfo(boundsOf(ctx, statementTimeoutMs, ctx.signal));
    return { handle: { client, key, runs: createRuns(), statementTimeoutMs } };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** One call over the session, its requests ended by the call or by `cancelled`. */
async function call<T>(
  session: ThethingsstackSession,
  ctx: CallContext,
  work: (surface: Surface) => Promise<T>,
  cancelled?: AbortSignal,
): Promise<T> {
  const { client, key, statementTimeoutMs } = session;
  const signal = cancelled === undefined ? ctx.signal : AbortSignal.any([ctx.signal, cancelled]);
  try {
    return await work({ client, key, bounds: () => boundsOf(ctx, statementTimeoutMs, signal) });
  } catch (error) {
    throw toThrown(error);
  }
}

async function execute(
  session: ThethingsstackSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  const answer = await session.runs
    .track(runId, (cancelled) => call(session, ctx, (surface) => runRead(surface, statement, page), cancelled))
    .catch((error: unknown) => {
      throw toThrown(error);
    });
  return {
    results: [
      rowsSource(
        answer.columns.map((name) => ({ name })),
        answer.rows,
        answer.rows.length,
      ),
    ],
    warnings: answer.warnings.map((message) => ({ message })),
    executionTimeMs: Math.round(performance.now() - started),
    pageApplied: true,
    ...(answer.bounded ? { boundApplied: true } : {}),
  };
}

async function tree(session: ThethingsstackSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  switch (request.action) {
    case "containers":
      return { containers: await call(session, ctx, listContainers) };
    case "count":
      return { counts: await call(session, ctx, (surface) => countObjects(surface, request.container)) };
    case "list":
      return { objects: await call(session, ctx, (surface) => listObjects(surface, request.container, request.kind)) };
    // Neither kind has columns, so a description reads nothing.
    case "describe":
      return { detail: { path: request.path, columns: [], indexes: [], foreignKeys: [] } };
    case "describeMany":
      return { details: [] };
  }
}

async function panel(session: ThethingsstackSession, name: string, ctx: CallContext): Promise<MonitoringPanelAnswer> {
  // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
  if (name !== "overview") {
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  }
  return { overview: await call(session, ctx, readOverview) };
}

export function thethingsstackProviderImpl(): ProviderImpl<ThethingsstackSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, readHealth),
    console: {
      execute,
      cancel: async (session, { runId }) => ({ cancelled: session.runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (session, { path }, ctx) => call(session, ctx, (surface) => readSource(surface, path)),
    },
    monitoring: { panel: (session, request, ctx) => panel(session, request.panel, ctx) },
    testConnection: {
      check: (session, ctx) =>
        call(session, ctx, async (surface) => {
          await surface.client.checkMainHost(surface.bounds());
          return { cautions: await checkCautions(surface) };
        }),
    },
  };
}
