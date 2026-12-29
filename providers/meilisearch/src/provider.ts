/**
 * Meilisearch's provider record: the indexes a key can see, the editor's reads and document writes, and what the server
 * states of itself. This module holds the session, each call's time and the one way a failure leaves; what a call asks
 * for is in the module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, the runs that are out
 * and the pages a result can go on from. A close ends the client, which stops the requests that are out and those that
 * wait for a socket.
 *
 * A request ends at the earliest of its own bound, the connection's statement timeout and the call's deadline, and with
 * the call, the session or a cancel. The later parts of a result are asked for within the time of the execute call.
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
import { countIndexes, describeAll, describeOne, listIndexes } from "./objects";
import { openServer } from "./opening";
import { createPositions, type Positions } from "./positions";
import { createRuns, type Run, type Runs } from "./runs";
import { readSource } from "./source";

/** The most one request takes, whatever its call allows. */
const REQUEST_TIMEOUT_MS = 30_000;
/** How long the end of a task is waited for, and what is left of the call's own times for the answer. */
const WAIT_MS = 25_000;
const LEFT_OF_STATEMENT_MS = 1_000;
const LEFT_OF_CALL_MS = 2_000;
/** A timer may fire this much before its time. */
const EARLY_MS = 50;

export interface MeilisearchSession {
  readonly client: Client;
  /** Undefined where this key may not read it. */
  readonly version: string | undefined;
  readonly hasKey: boolean;
  /** The connection's own read-only mode, or a read-only open of Studio's. */
  readonly readOnly: boolean;
  readonly runs: Runs;
  readonly positions: Positions;
  readonly statementTimeoutMs: number | undefined;
}

/** Sends a call's requests within its time, ended by the call or by `stopped`. */
function sender(
  { client, statementTimeoutMs }: Pick<MeilisearchSession, "client" | "statementTimeoutMs">,
  ctx: CallContext,
  stopped?: AbortSignal,
): Send {
  const signal = stopped === undefined ? ctx.signal : AbortSignal.any([ctx.signal, stopped]);
  const most = Math.min(REQUEST_TIMEOUT_MS, statementTimeoutMs ?? REQUEST_TIMEOUT_MS);
  return (request) => client.send(request, { signal, timeoutMs: Math.min(most, ctx.deadline - Date.now()) });
}

async function open(ctx: OpenContext): Promise<OpenAnswer<MeilisearchSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    client = createClient(options, egress);
    const { statementTimeoutMs, policy } = ctx;
    const version = await openServer(sender({ client, statementTimeoutMs }, ctx), client.shows);
    return {
      handle: {
        client,
        version,
        hasKey: options.key !== "",
        readOnly: policy.refuseWrites || policy.readOnly,
        runs: createRuns(),
        positions: createPositions(),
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
async function call<T>(session: MeilisearchSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> {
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

/** Fires where `run` is cancelled or the caller goes, and not where the call's time is over. */
function stopOf(run: Run, { signal, deadline }: CallContext): AbortSignal {
  const gone = new AbortController();
  const left = (): void => {
    if (Date.now() < deadline - EARLY_MS) gone.abort();
  };
  if (signal.aborted) left();
  else signal.addEventListener("abort", left, { once: true });
  return AbortSignal.any([run.signal, gone.signal]);
}

async function execute(
  session: MeilisearchSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const run = session.runs.start(runId);
    const { client, positions, readOnly, statementTimeoutMs = Number.POSITIVE_INFINITY } = session;
    const answer = await runStatement({
      send: sender(session, ctx, run.signal),
      after: (timeoutMs) => (request) =>
        client.send(request, { signal: new AbortController().signal, timeoutMs, aside: true }),
      stop: stopOf(run, ctx),
      waitMs: Math.min(WAIT_MS, statementTimeoutMs - LEFT_OF_STATEMENT_MS, ctx.deadline - Date.now() - LEFT_OF_CALL_MS),
      shows: client.shows,
      positions,
      run,
      readOnly,
      statement,
      page,
    });
    return {
      ...answer,
      results: answer.results.map(thrownFrom),
      executionTimeMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(session: MeilisearchSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    switch (request.action) {
      case "containers":
        return { containers: [] };
      case "count":
        return { counts: await countIndexes(send) };
      case "list":
        return { objects: await listIndexes(send) };
      case "describe":
        return { detail: await describeOne(send, request.path) };
      case "describeMany":
        return describeAll(send, request.limit);
    }
  });
}

function panel(session: MeilisearchSession, name: string, ctx: CallContext): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    if (name === "overview") return { overview: await readOverview(send, session.client.shows) };
    if (name === "tables") return { tables: await readTables(send) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function meilisearchProviderImpl(): ProviderImpl<MeilisearchSession> {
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
      source: (session, { path, kind }, ctx) => call(session, ctx, (send) => readSource(send, path, kind)),
    },
    monitoring: { panel: (session, request, ctx) => panel(session, request.panel, ctx) },
    testConnection: {
      check: (session, ctx) => call(session, ctx, async (send) => ({ cautions: await checkCautions(send, session) })),
    },
  };
}
