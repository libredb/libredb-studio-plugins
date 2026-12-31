/**
 * The provider record of Apache Pulsar: what its topics store, read over the admin API and never consumed. This module
 * holds the session, each call's time and the one way a failure leaves; what a call asks for is in the module of its
 * name.
 *
 * A session is one open: its client, which dials through the open's egress service, the runs that are out, the pages a
 * result can go on from and the last listings of topics. A close ends the client and with it every request that waits.
 *
 * A request ends at the earliest of its own bound, the connection's statement timeout and the call's deadline, and
 * with the call or a cancel. The later parts of a result are asked for within the time of the execute call.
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
  type ResultSource,
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import { checkCautions } from "./cautions";
import { type Client, createClient, type Reader } from "./client";
import { type ConnectionOptions, readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { runStatement } from "./execute";
import { openServer, readHealth, readOverview } from "./monitoring";
import {
  countObjects,
  createTopics,
  describeAll,
  describeOne,
  listContainers,
  listObjects,
  type Topics,
} from "./objects";
import { createPositions, type Positions } from "./positions";
import { createRuns, type Runs } from "./runs";
import { readSource } from "./source";

/** The most one request takes, whatever its call allows, and those of an open, and of a call that asks how it is. */
const REQUEST_MS = 30_000;
const OPEN_MS = 10_000;
const STATE_MS = 5_000;

export interface PulsarSession {
  readonly client: Client;
  readonly options: ConnectionOptions;
  readonly runs: Runs;
  readonly positions: Positions;
  readonly topics: Topics;
  readonly version: string | undefined;
  readonly readOnly: boolean;
  readonly statementTimeoutMs: number | undefined;
}

/** How long a request of a call may take from now on. */
function timeOf(ctx: CallContext, statementTimeoutMs: number | undefined, most: number): () => number {
  const bound = Math.min(most, statementTimeoutMs ?? most);
  return () => Math.min(bound, ctx.deadline - Date.now());
}

async function open(ctx: OpenContext): Promise<OpenAnswer<PulsarSession>> {
  let client: Client | undefined;
  try {
    const options = readConnectionOptions(ctx);
    const { statementTimeoutMs, policy } = ctx;
    client = createClient(options, requireEgress(ctx.socketEgress));
    const version = await openServer(client.reader(ctx.signal, timeOf(ctx, undefined, OPEN_MS)));
    return {
      handle: {
        client,
        options,
        version,
        readOnly: policy.refuseWrites || policy.readOnly,
        runs: createRuns(),
        positions: createPositions(),
        topics: createTopics(),
        statementTimeoutMs,
      },
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that is not the editor's. */
async function call<T>(
  { client, statementTimeoutMs }: PulsarSession,
  ctx: CallContext,
  work: (reader: Reader) => Promise<T>,
  most = REQUEST_MS,
): Promise<T> {
  try {
    return await work(client.reader(ctx.signal, timeOf(ctx, statementTimeoutMs, most)));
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
  { client, runs, positions, readOnly, statementTimeoutMs }: PulsarSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const run = runs.start(runId);
    const signal = AbortSignal.any([ctx.signal, run.signal]);
    const reader = client.reader(signal, timeOf(ctx, statementTimeoutMs, REQUEST_MS));
    const answer = await runStatement({
      reader,
      search: client.search,
      readOnly,
      positions,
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

function tree(session: PulsarSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  const { topics, options } = session;
  return call<TreeAnswer>(session, ctx, async (reader) => {
    switch (request.action) {
      case "containers":
        return { containers: await listContainers(reader, options, request.parent) };
      case "count":
        return { counts: await countObjects(topics, reader, request.container) };
      case "list":
        return { objects: await listObjects(topics, reader, request.container, request.kind) };
      case "describe":
        return { detail: await describeOne(topics, reader, request.path, request.kind) };
      case "describeMany":
        return describeAll(topics, reader, request);
    }
  });
}

function panel(
  session: PulsarSession,
  request: MonitoringPanelRequest,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (reader) => {
    if (request.panel === "overview") return { overview: await readOverview(reader) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function pulsarProviderImpl(): ProviderImpl<PulsarSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (reader) => readHealth(reader, session.version), STATE_MS),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) =>
        call(session, ctx, (reader) => readSource(session.topics, reader, session.client.search, path, kind)),
    },
    monitoring: { panel },
    testConnection: {
      check: (session, ctx) =>
        call(session, ctx, async (reader) => ({ cautions: await checkCautions(reader, session) }), STATE_MS),
    },
  };
}
