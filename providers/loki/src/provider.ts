/**
 * Loki's provider record: the labels and values of the last day, the editor's queries, and what the server states of
 * itself. This module holds the session, each call's time and the one way a failure leaves; what a call asks for is in
 * the module of its name.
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
import type { EntryLimit } from "./lines";
import { asksTwice, readHealth, readOverview, readVersion } from "./monitoring";
import { countValues, describeAll, describeOne, listLabels, listValues } from "./objects";
import { createPositions, type Positions } from "./positions";
import { createRuns, type Runs } from "./runs";
import { readSource } from "./source";

/** The most one request takes, whatever its call allows: a query, and anything else. */
const QUERY_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** The most lines a server gives in one answer unless it says otherwise. */
const DEFAULT_ENTRY_LIMIT = 5_000;

export interface LokiSession {
  readonly client: Client;
  /** Undefined where a gateway keeps it. */
  readonly version: string | undefined;
  readonly runs: Runs;
  readonly positions: Positions;
  readonly entryLimit: EntryLimit;
  readonly statementTimeoutMs: number | undefined;
}

/** Sends a call's requests within its time, ended by the call or by `stopped`. */
function sender(
  { client, statementTimeoutMs }: Pick<LokiSession, "client" | "statementTimeoutMs">,
  ctx: CallContext,
  stopped?: AbortSignal,
): Send {
  const signal = stopped === undefined ? ctx.signal : AbortSignal.any([ctx.signal, stopped]);
  const left = () => ctx.deadline - Date.now();
  const whole = left();
  return (request, atMostMs = QUERY_TIMEOUT_MS) => {
    const isQuery = request.route === "query" || request.route === "queryRange";
    const most = Math.min(isQuery ? QUERY_TIMEOUT_MS : REQUEST_TIMEOUT_MS, statementTimeoutMs ?? QUERY_TIMEOUT_MS);
    return client.send(request, { signal, timeoutMs: Math.min(most, left(), atMostMs), callMs: Math.min(most, whole) });
  };
}

async function open(ctx: OpenContext): Promise<OpenAnswer<LokiSession>> {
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
        entryLimit: { most: DEFAULT_ENTRY_LIMIT },
        statementTimeoutMs,
      },
      ...(version === undefined ? {} : { serverVersion: version }),
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that reads no line for the editor, whose answers are bounded together. */
async function call<T>(session: LokiSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> {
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
  session: LokiSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const run = session.runs.start(runId);
    const { positions, entryLimit, version } = session;
    const send = sender(session, ctx, run.signal);
    const answer = await runStatement({
      send,
      positions,
      entryLimit,
      asksTwice: asksTwice(version),
      run,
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

function tree(session: LokiSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    switch (request.action) {
      case "containers":
        return { containers: await listLabels(send) };
      case "count":
        return { counts: await countValues(send, request.container) };
      case "list":
        return { objects: await listValues(send, request.container) };
      case "describe":
        return { detail: await describeOne(send, request.path) };
      case "describeMany":
        return describeAll(send, request.container, request.limit);
    }
  });
}

function panel(session: LokiSession, name: string, ctx: CallContext): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    if (name === "overview") return { overview: await readOverview(send, session.version) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function lokiProviderImpl(): ProviderImpl<LokiSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (send) => readHealth(send, session.version)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (session, { path }, ctx) => call(session, ctx, (send) => readSource(send, path)),
    },
    monitoring: { panel: (session, request, ctx) => panel(session, request.panel, ctx) },
    testConnection: {
      check: (session, ctx) =>
        call(session, ctx, async (send) => ({ cautions: await checkCautions(send, session.version) })),
    },
  };
}
