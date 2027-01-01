/**
 * Graylog's provider record: the streams with their fields, the editor's queries, and what the server states of itself.
 * This module holds the session, each call's time and the one way a failure leaves; what a call asks for is in the
 * module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, the runs that are out
 * and the places a result can go on from. A close ends the client, which stops the requests that are out and those that
 * wait for a socket.
 *
 * A request ends at the earliest of its own bound, the connection's statement timeout and the call's deadline, and with
 * the call, the session or a cancel. The pages after the first of a result are asked for within the execute call.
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
import { checkCautions } from "./cautions";
import { type Client, createClient, type Send } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { runStatement } from "./execute";
import { readHealth, readOverview, readVersion } from "./monitoring";
import { countStreams, describeAll, describeOne, treeStreams } from "./objects";
import { createPositions, type Positions } from "./positions";
import type { RouteName } from "./routes";
import { createRuns, type Runs } from "./runs";

/** The most one request takes, whatever its call allows. */
const REQUEST_TIMEOUT_MS: Readonly<Record<RouteName, number>> = {
  search: 60_000,
  streams: 30_000,
  fields: 30_000,
  system: 30_000,
  // Asked beside every read, which waits for it.
  storage: 5_000,
};

export interface GraylogSession {
  readonly client: Client;
  readonly version: string;
  readonly runs: Runs;
  readonly positions: Positions;
  readonly statementTimeoutMs: number | undefined;
}

/** Sends a call's requests within its time, ended by the call or by `stopped`. */
function sender(
  { client, statementTimeoutMs }: Pick<GraylogSession, "client" | "statementTimeoutMs">,
  ctx: CallContext,
  stopped?: AbortSignal,
): Send {
  const signal = stopped === undefined ? ctx.signal : AbortSignal.any([ctx.signal, stopped]);
  const left = () => ctx.deadline - Date.now();
  const whole = left();
  return (request) => {
    const most = Math.min(REQUEST_TIMEOUT_MS[request.route], statementTimeoutMs ?? Number.POSITIVE_INFINITY);
    return client.send(request, { signal, timeoutMs: Math.min(most, left()), callMs: Math.min(most, whole) });
  };
}

async function open(ctx: OpenContext): Promise<OpenAnswer<GraylogSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    client = createClient(readConnectionOptions(ctx), egress);
    const { statementTimeoutMs } = ctx;
    const version = await readVersion(sender({ client, statementTimeoutMs }, ctx));
    return {
      handle: {
        client,
        version,
        runs: createRuns(),
        positions: createPositions(),
        statementTimeoutMs,
      },
      serverVersion: version,
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that reads no message for the editor, whose answers are bounded together. */
async function call<T>(session: GraylogSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> {
  try {
    return await work(withinTotal(sender(session, ctx)));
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
  session: GraylogSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const run = session.runs.start(runId);
    const send = sender(session, ctx, run.signal);
    const answer = await runStatement({ send, positions: session.positions, run, statement, page });
    return {
      ...answer,
      results: answer.results.map(thrownFrom),
      executionTimeMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(session: GraylogSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    switch (request.action) {
      case "containers":
        return { containers: [] };
      case "count":
        return { counts: await countStreams(send) };
      case "list":
        return { objects: await treeStreams(send) };
      case "describe":
        return { detail: await describeOne(send, request.path) };
      case "describeMany":
        return describeAll(send, request.limit);
    }
  });
}

function panel(session: GraylogSession, name: string, ctx: CallContext): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    if (name === "overview") return { overview: await readOverview(send, session.version) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function graylogProviderImpl(): ProviderImpl<GraylogSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (send) => readHealth(send)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: { tree },
    monitoring: { panel: (session, request, ctx) => panel(session, request.panel, ctx) },
    testConnection: {
      check: (session, ctx) =>
        call(session, ctx, async (send) => ({ cautions: await checkCautions(send, session.version) })),
    },
  };
}
