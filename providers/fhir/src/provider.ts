/**
 * The provider record of a FHIR server: the kinds of record it has, the editor's requests, and its health. This module
 * holds the session, each call's time and the one way a failure leaves; what a call asks for is in the module of its
 * name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, what the server stated
 * of itself then, the runs that are out and the pages a result can go on from. A close ends the client, which stops the
 * requests that are out and those that wait for a socket.
 *
 * A request ends at the earliest of its own bound, the connection's statement timeout and the call's deadline, and with
 * the call, the session or a cancel. The later parts of a result are asked for within the time of the execute call.
 */
import type {
  CallContext,
  ExecuteAnswer,
  ExecuteRequest,
  OpenAnswer,
  OpenContext,
  ProviderImpl,
  ResultSource,
  TreeAnswer,
  TreeRequest,
} from "@libredb/provider-sdk/calls";
import { checkCautions } from "./cautions";
import { type Client, createClient, type Send } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { runStatement } from "./execute";
import type { Addresses } from "./links";
import { readHealth } from "./monitoring";
import { countObjects, describeObject, describeObjects, listObjects } from "./objects";
import { type Opened, openServer } from "./opening";
import { createPositions, type Positions } from "./positions";
import { createRuns, type Runs } from "./runs";
import { readSource } from "./source";

/** The most one request takes, whatever its call allows. */
const REQUEST_TIMEOUT_MS = 60_000;
/** The most the requests of an open take together. */
const OPEN_TIMEOUT_MS = 30_000;

export interface FhirSession extends Opened {
  readonly client: Client;
  readonly addresses: Addresses;
  readonly runs: Runs;
  readonly positions: Positions;
  readonly statementTimeoutMs: number | undefined;
}

/** Sends a call's requests within its time, ended by the call or by `stopped`. `atMostMs` bounds the call itself. */
function sender(
  { client, statementTimeoutMs }: Pick<FhirSession, "client" | "statementTimeoutMs">,
  ctx: CallContext,
  { stopped, atMostMs = Number.POSITIVE_INFINITY }: { stopped?: AbortSignal; atMostMs?: number } = {},
): Send {
  const signal = stopped === undefined ? ctx.signal : AbortSignal.any([ctx.signal, stopped]);
  const deadline = Math.min(ctx.deadline, Date.now() + atMostMs);
  const left = () => deadline - Date.now();
  const whole = left();
  const most = Math.min(REQUEST_TIMEOUT_MS, statementTimeoutMs ?? REQUEST_TIMEOUT_MS);
  return (request) =>
    client.send(request, { signal, timeoutMs: Math.min(most, left()), callMs: Math.min(most, whole) });
}

async function open(ctx: OpenContext): Promise<OpenAnswer<FhirSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    client = createClient(options, egress);
    const { statementTimeoutMs } = ctx;
    const send = sender({ client, statementTimeoutMs }, ctx, { atMostMs: OPEN_TIMEOUT_MS });
    const opened = await openServer(send, client.quotes);
    const { basePath, address } = options;
    return {
      handle: {
        ...opened,
        client,
        addresses: { basePath, address, stated: opened.description.url },
        runs: createRuns(),
        positions: createPositions(),
        statementTimeoutMs,
      },
      serverVersion: opened.description.version,
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call, whose failure leaves as the SDK's. */
async function call<T>(session: FhirSession, ctx: CallContext, work: (send: Send) => T | Promise<T>): Promise<T> {
  try {
    return await work(sender(session, ctx));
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
  session: FhirSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const run = session.runs.start(runId);
    const { positions, addresses, description, client } = session;
    const send = sender(session, ctx, { stopped: run.signal });
    const { quotes } = client;
    const answer = await runStatement({ send, positions, addresses, description, quotes, run, statement, page });
    return {
      ...answer,
      results: answer.results.map(thrownFrom),
      executionTimeMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

function treeOf({ description }: FhirSession, request: TreeRequest): TreeAnswer {
  switch (request.action) {
    case "containers":
      return { containers: [] };
    case "count":
      return { counts: countObjects(description) };
    case "list":
      return { objects: listObjects(description) };
    case "describe":
      return { detail: describeObject(request.path, description) };
    case "describeMany":
      return describeObjects(description, request.limit);
  }
}

export function fhirProviderImpl(): ProviderImpl<FhirSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (send) => readHealth(send, session)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: {
      tree: (session, request, ctx) => call(session, ctx, () => treeOf(session, request)),
      source: (session, { path }, ctx) => call(session, ctx, (send) => readSource(send, path, session.description)),
    },
    testConnection: {
      check: (session, ctx) => call(session, ctx, async (send) => ({ cautions: await checkCautions(send, session) })),
    },
  };
}
