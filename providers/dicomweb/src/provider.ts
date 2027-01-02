/**
 * The provider record of a DICOMweb archive: the levels it is searched at, the editor's requests, and its health. This module
 * holds the session, each call's time and the one way a failure leaves; what a call asks for is in the module of its
 * name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, what the open
 * showed of the archive, the runs that are out and the pages a result can go on from. A close ends the client, which stops the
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
import { readHealth } from "./monitoring";
import { countObjects, describeObject, describeObjects, listObjects } from "./objects";
import { askTrial, type Opened } from "./opening";
import { createPositions, type Positions } from "./positions";
import { createRuns, type Runs } from "./runs";

/** The most one request takes, whatever its call allows. */
const REQUEST_TIMEOUT_MS = 60_000;
/** The most the requests of an open take together. */
const OPEN_TIMEOUT_MS = 30_000;

export interface DicomwebSession extends Opened {
  readonly client: Client;
  /** The connection's own address, as a user may paste it. */
  readonly address: string;
  readonly runs: Runs;
  readonly positions: Positions;
  readonly statementTimeoutMs: number | undefined;
}

/** Sends a call's requests within its time, ended by the call or by `stopped`. `atMostMs` bounds the call itself. */
function sender(
  { client, statementTimeoutMs }: Pick<DicomwebSession, "client" | "statementTimeoutMs">,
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

async function open(ctx: OpenContext): Promise<OpenAnswer<DicomwebSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    client = createClient(options, egress);
    const { statementTimeoutMs } = ctx;
    const send = sender({ client, statementTimeoutMs }, ctx, { atMostMs: OPEN_TIMEOUT_MS });
    const opened = await askTrial(send);
    return {
      handle: {
        ...opened,
        client,
        address: options.address,
        runs: createRuns(),
        positions: createPositions(),
        statementTimeoutMs,
      },
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call, whose failure leaves as the SDK's. */
async function call<T>(session: DicomwebSession, ctx: CallContext, work: (send: Send) => T | Promise<T>): Promise<T> {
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
  session: DicomwebSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const run = session.runs.start(runId);
    const { positions, address, client } = session;
    const send = sender(session, ctx, { stopped: run.signal });
    const answer = await runStatement({ send, positions, address, quotes: client.quotes, run, statement, page });
    return {
      ...answer,
      results: answer.results.map(thrownFrom),
      executionTimeMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

function treeOf(request: TreeRequest): TreeAnswer {
  switch (request.action) {
    case "containers":
      return { containers: [] };
    case "count":
      return { counts: countObjects() };
    case "list":
      return { objects: listObjects() };
    case "describe":
      return { detail: describeObject(request.path) };
    case "describeMany":
      return describeObjects(request.limit);
  }
}

export function dicomwebProviderImpl(): ProviderImpl<DicomwebSession> {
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
    objects: {
      tree: (session, request, ctx) => call(session, ctx, () => treeOf(request)),
    },
    testConnection: {
      check: (session, ctx) => call(session, ctx, () => ({ cautions: checkCautions(session) })),
    },
  };
}
