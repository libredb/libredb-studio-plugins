/**
 * The provider record of ZooKeeper: its nodes, read and written by the commands of `zkCli.sh`. This module holds the
 * session, each call's time and the one way a failure leaves; what a call asks for is in the module of its name.
 *
 * A session is one open: its client with one connection, which dials through the open's egress service, the runs that
 * are out and the pages a result can go on from. A close ends the connection and with it every request that waits.
 *
 * A request ends at the earliest of its own bound, the connection's statement timeout and the call's deadline, and
 * with the call, the session or a cancel. The later parts of a result are asked for within the time of the execute
 * call.
 */
import {
  type CallContext,
  CallRefusalError,
  type ExecuteAnswer,
  type ExecuteRequest,
  type OpenAnswer,
  type OpenContext,
  type ProviderImpl,
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import { checkCautions } from "./cautions";
import { type CallBounds, type Client, createClient, EDITOR_BOUNDS, type Reader } from "./client";
import { type ConnectionOptions, readConnectionOptions } from "./connection-options";
import { toThrown } from "./errors";
import { runStatement } from "./execute";
import { keyScanPage } from "./key-scan";
import { askedState, readHealth, readOverview } from "./monitoring";
import { createPositions, type Positions } from "./positions";
import { createRuns, type Runs } from "./runs";
import { readSource } from "./source";

/** The most one request takes, whatever its call allows, and the most one takes that only asks how the server is. */
const REQUEST_MS = 30_000;
const STATE_MS = 5_000;

export interface ZookeeperSession {
  readonly client: Client;
  readonly options: ConnectionOptions;
  readonly readOnly: boolean;
  readonly runs: Runs;
  readonly positions: Positions;
  readonly statementTimeoutMs: number | undefined;
  /** What the server stated as the session was opened, where it did. */
  readonly version: string | undefined;
}

/** How long a request of a call may take from now on. */
function timeOf(ctx: CallContext, statementTimeoutMs: number | undefined, most: number): () => number {
  const bound = Math.min(most, statementTimeoutMs ?? most);
  return () => Math.min(bound, ctx.deadline - Date.now());
}

async function open(ctx: OpenContext): Promise<OpenAnswer<ZookeeperSession>> {
  let client: Client | undefined;
  try {
    const options = readConnectionOptions(ctx);
    const { statementTimeoutMs, socketEgress, policy } = ctx;
    const readOnly = policy.refuseWrites || policy.readOnly;
    client = createClient(options, socketEgress, readOnly);
    const reader = client.reader(ctx.signal, timeOf(ctx, undefined, REQUEST_MS));
    await reader.sessionTimeout();
    // Asked for once the session is there: a server may take one connection of an address and no second.
    const { version } = await askedState(reader);
    return {
      handle: {
        client,
        options,
        readOnly,
        runs: createRuns(),
        positions: createPositions(),
        statementTimeoutMs,
        version,
      },
    };
  } catch (error) {
    await client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that is not the editor's. */
async function call<T>(
  { client, statementTimeoutMs }: ZookeeperSession,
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

/** `bounds` is a parameter for the tests alone. */
async function execute(
  { client, readOnly, runs, positions, statementTimeoutMs }: ZookeeperSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
  bounds: CallBounds,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const run = runs.start(runId);
    const signal = AbortSignal.any([ctx.signal, run.signal]);
    const reader = client.reader(signal, timeOf(ctx, statementTimeoutMs, REQUEST_MS), bounds);
    const answer = await runStatement({ reader, positions, run, readOnly, statement, page });
    return {
      ...answer,
      results: answer.results.map(thrownFrom),
      executionTimeMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

export function zookeeperProviderImpl(editorBounds: CallBounds = EDITOR_BOUNDS): ProviderImpl<ZookeeperSession> {
  return {
    open,
    close: ({ client }) => client.close(),
    health: (session, ctx) => call(session, ctx, (reader) => readHealth(reader, session.version), STATE_MS),
    console: {
      execute: (session, request, ctx) => execute(session, request, ctx, editorBounds),
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: {
      source: (session, { path, kind }, ctx) => call(session, ctx, (reader) => readSource(reader, path, kind)),
      keyScan: (session, request, ctx) => call(session, ctx, (reader) => keyScanPage(reader, request)),
    },
    monitoring: {
      panel: (session, request, ctx) =>
        call(session, ctx, async (reader) => {
          if (request.panel === "overview") return { overview: await readOverview(reader) };
          // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
          throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
        }),
    },
    testConnection: {
      check: (session, ctx) =>
        call(session, ctx, async (reader) => ({ cautions: await checkCautions(reader, session.options) }), STATE_MS),
    },
  };
}
