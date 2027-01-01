/**
 * Typesense's provider record: what a key can see of the server, the editor's searches, and what the server states of
 * itself. This module holds the session, each call's time and the one way a failure leaves; what a call asks
 * for is in the module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, the runs that are out
 * and the pages a result can go on from. A close ends the client, which stops the requests that are out and those that
 * wait for a socket.
 *
 * A request ends at the earliest of its own bound, the connection's statement timeout and the call's deadline, and with
 * the call, the session or a cancel. The server bounds a search too, and the package never waits for that alone. The later parts of a result are asked for within the time of the execute call.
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
import { readHealth, readOverview, readTables } from "./monitoring";
import { countKinds, describeAll, describeOne, type Kind, listObjects } from "./objects";
import { openServer } from "./opening";
import { createPositions, type Positions } from "./positions";
import { type PageSize, usualPageSize } from "./reader";
import { createRuns, type Runs } from "./runs";
import { readSource } from "./source";

/** The most one request takes, whatever its call allows: the four searches of one request have 15 seconds each. */
const SEARCH_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** The most the requests of an open take together. */
const OPEN_TIMEOUT_MS = 10_000;

export interface TypesenseSession {
  readonly client: Client;
  /** Undefined where this key may not read it. */
  readonly version: string | undefined;
  readonly runs: Runs;
  readonly positions: Positions;
  readonly pageSize: PageSize;
  readonly statementTimeoutMs: number | undefined;
}

/** Sends a call's requests within its time, ended by the call or by `stopped`. `atMostMs` bounds the call itself. */
function sender(
  { client, statementTimeoutMs }: Pick<TypesenseSession, "client" | "statementTimeoutMs">,
  ctx: CallContext,
  { stopped, atMostMs = Number.POSITIVE_INFINITY }: { stopped?: AbortSignal; atMostMs?: number } = {},
): Send {
  const signal = stopped === undefined ? ctx.signal : AbortSignal.any([ctx.signal, stopped]);
  const deadline = Math.min(ctx.deadline, Date.now() + atMostMs);
  const left = () => deadline - Date.now();
  const whole = left();
  return (request) => {
    const own = request.route === "search" ? SEARCH_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
    const most = Math.min(own, statementTimeoutMs ?? own);
    return client.send(request, { signal, timeoutMs: Math.min(most, left()), callMs: Math.min(most, whole) });
  };
}

async function open(ctx: OpenContext): Promise<OpenAnswer<TypesenseSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    client = createClient(options, egress);
    const { statementTimeoutMs } = ctx;
    const version = await openServer(sender({ client, statementTimeoutMs }, ctx, { atMostMs: OPEN_TIMEOUT_MS }), {
      shows: client.shows,
      hasKey: options.key !== "",
      collection: options.collection,
    });
    return {
      handle: {
        client,
        version,
        runs: createRuns(),
        positions: createPositions(),
        pageSize: usualPageSize(),
        statementTimeoutMs,
      },
      ...(version === undefined ? {} : { serverVersion: version }),
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that reads no document for the editor, whose answers are bounded together. */
async function call<T>(session: TypesenseSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> {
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
  session: TypesenseSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const run = session.runs.start(runId);
    const { positions, pageSize } = session;
    const send = sender(session, ctx, { stopped: run.signal });
    const answer = await runStatement({ send, positions, pageSize, run, statement, page });
    return {
      ...answer,
      results: answer.results.map(thrownFrom),
      executionTimeMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(session: TypesenseSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    switch (request.action) {
      case "containers":
        return { containers: [] };
      case "count":
        return { counts: await countKinds(send) };
      case "list":
        return { objects: await listObjects(send, request.kind as Kind) };
      case "describe":
        return { detail: await describeOne(send, request.path, request.kind as Kind) };
      case "describeMany":
        return describeAll(send, request.kind as Kind, request.limit);
    }
  });
}

function panel(session: TypesenseSession, name: string, ctx: CallContext): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    if (name === "overview") return { overview: await readOverview(send, session.client.shows) };
    if (name === "tables") return { tables: await readTables(send) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function typesenseProviderImpl(): ProviderImpl<TypesenseSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (send) => readHealth(send, session.client.shows)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) => call(session, ctx, (send) => readSource(send, path, kind as Kind)),
    },
    monitoring: { panel: (session, request, ctx) => panel(session, request.panel, ctx) },
    testConnection: {
      check: (session, ctx) =>
        call(session, ctx, async (send) => ({ cautions: await checkCautions(send, session.version) })),
    },
  };
}
