/**
 * Solr's provider record: the collections and cores a user can see, the editor's searches and writes, and what the
 * server states of itself. This module holds the session, each call's time and the one way a failure leaves; what a
 * call asks for is in the module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, the runs that are out
 * and the pages a result can go on from. A close ends the client, which stops the requests that are out and those that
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
import { readHealth, readMode, readOverview, readTables, type Server } from "./monitoring";
import { countKinds, describeAll, describeOne, type Kind, listNames } from "./objects";
import { createPositions, type Positions } from "./positions";
import { createRuns, type Run, type Runs } from "./runs";
import { readSource } from "./source";

/** The most one request takes, whatever its call allows. */
const REQUEST_TIMEOUT_MS = 30_000;
/** How long the server is asked to end a search whose run is over for the user already. */
const CANCEL_TIMEOUT_MS = 2_000;

export interface SolrSession extends Server {
  readonly client: Client;
  /** The connection's own read-only mode, or a read-only open of Studio's. */
  readonly readOnly: boolean;
  readonly runs: Runs;
  readonly positions: Positions;
  readonly statementTimeoutMs: number | undefined;
}

/** Sends a call's requests within its time, ended by the call or by `stopped`. */
function sender(
  { client, statementTimeoutMs }: Pick<SolrSession, "client" | "statementTimeoutMs">,
  ctx: CallContext,
  stopped?: AbortSignal,
): Send {
  const signal = stopped === undefined ? ctx.signal : AbortSignal.any([ctx.signal, stopped]);
  const most = Math.min(REQUEST_TIMEOUT_MS, statementTimeoutMs ?? REQUEST_TIMEOUT_MS);
  return (request) => client.send(request, { signal, timeoutMs: Math.min(most, ctx.deadline - Date.now()) });
}

/**
 * `send` for a run on a SolrCloud, which ends a search by the id it was sent with: each search takes one, and the run
 * knows it for as long as the search is out. A standalone server does not track them.
 */
function cancellable(send: Send, run: Run): Send {
  return async (request) => {
    if (request.route !== "select" || request.name === undefined) return send(request);
    const uuid = crypto.randomUUID();
    run.searches({ collection: request.name, uuid });
    try {
      return await send({ ...request, options: { canCancel: "true", queryUUID: uuid } });
    } finally {
      run.searches(undefined);
    }
  };
}

async function open(ctx: OpenContext): Promise<OpenAnswer<SolrSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    client = createClient(readConnectionOptions(ctx), egress);
    const { statementTimeoutMs, policy } = ctx;
    const server = await readMode(sender({ client, statementTimeoutMs }, ctx));
    return {
      handle: {
        ...server,
        client,
        readOnly: policy.refuseWrites || policy.readOnly,
        runs: createRuns(),
        positions: createPositions(),
        statementTimeoutMs,
      },
      ...(server.version === undefined ? {} : { serverVersion: server.version }),
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that reads no document for the editor, whose answers are bounded together. */
async function call<T>(session: SolrSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> {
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
  session: SolrSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const run = session.runs.start(runId);
    const { positions, readOnly, mode } = session;
    const sent = sender(session, ctx, run.signal);
    const send = mode === "solrcloud" ? cancellable(sent, run) : sent;
    const answer = await runStatement({ send, positions, run, readOnly, statement, page });
    return {
      ...answer,
      results: answer.results.map(thrownFrom),
      executionTimeMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

/** Ends a run here first, and then the search it had out on the server. */
async function cancel({ runs, client }: SolrSession, runId: string, ctx: CallContext): Promise<boolean> {
  const run = runs.cancel(runId);
  if (run?.search !== undefined) {
    const { collection: name, uuid: queryUUID } = run.search;
    await client
      .send(
        { route: "cancel", name, options: { queryUUID } },
        { signal: ctx.signal, timeoutMs: Math.min(CANCEL_TIMEOUT_MS, ctx.deadline - Date.now()) },
      )
      // The run is over for the user whatever this answers, and the search ends at its own time limit.
      .catch(() => undefined);
  }
  return run !== undefined;
}

function tree(session: SolrSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  const { mode } = session;
  return call<TreeAnswer>(session, ctx, async (send) => {
    switch (request.action) {
      case "containers":
        return { containers: [] };
      case "count":
        return { counts: await countKinds(send, mode) };
      case "list": {
        const names = await listNames(send, mode, request.kind as Kind);
        return { objects: names.map((name) => ({ path: [name], name, kind: request.kind })) };
      }
      case "describe":
        return { detail: await describeOne(send, request.path) };
      case "describeMany":
        return describeAll(send, mode, request.kind as Kind, request.limit);
    }
  });
}

function panel(session: SolrSession, name: string, ctx: CallContext): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    if (name === "overview") return { overview: await readOverview(send, session.mode) };
    if (name === "tables") return { tables: await readTables(send, session.mode) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function solrProviderImpl(): ProviderImpl<SolrSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, readHealth),
    console: {
      execute,
      cancel: async (session, { runId }, ctx) => ({ cancelled: await cancel(session, runId, ctx) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) => call(session, ctx, (send) => readSource(send, path, kind as Kind)),
    },
    monitoring: { panel: (session, request, ctx) => panel(session, request.panel, ctx) },
    testConnection: {
      check: (session, ctx) => call(session, ctx, async (send) => ({ cautions: await checkCautions(send, session) })),
    },
  };
}
