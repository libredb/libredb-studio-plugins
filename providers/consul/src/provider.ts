/**
 * The provider record of Consul: the keys of one datacenter with its services and nodes, through one agent. This module
 * holds the session, each call's time and the one way a failure leaves; what a call asks for is in the module of its
 * name.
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
  type OpenAnswer,
  type OpenContext,
  type ProviderImpl,
  type ResultSource,
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import { CALL_TOTAL, EDITOR_TOTAL, type Total, withinTotal } from "./answer-total";
import { checkCautions } from "./cautions";
import { type Client, createClient, type Send } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { runStatement } from "./execute";
import { keyScanPage } from "./key-scan";
import { readHealth, readOverview } from "./monitoring";
import { countObjects, describeObject, describeObjects, listObjects } from "./objects";
import { openServer } from "./opening";
import { createPositions, type Positions } from "./positions";
import { createRuns, type Run, type Runs } from "./runs";
import { readSource } from "./source";

/** The most one request takes, whatever its call allows, and the most the one of the health takes. */
const REQUEST_MS = 30_000;
const HEALTH_MS = 5_000;
/** A timer may fire this much before its time. */
const EARLY_MS = 50;

export interface ConsulSession {
  readonly client: Client;
  /** Undefined where the agent does not let it be read. */
  readonly version: string | undefined;
  readonly datacenter: string | undefined;
  readonly hasToken: boolean;
  readonly runs: Runs;
  readonly positions: Positions;
  /** The connection's own read-only mode, or a read-only open of Studio's. */
  readonly readOnly: boolean;
  readonly statementTimeoutMs: number | undefined;
}

interface Sending {
  /** Ends the requests beside the call's own signal. */
  readonly stopped?: AbortSignal;
  readonly most?: number;
}

/** Sends a call's requests within its time. */
function sender(
  { client, statementTimeoutMs }: Pick<ConsulSession, "client" | "statementTimeoutMs">,
  ctx: CallContext,
  { stopped, most = REQUEST_MS }: Sending = {},
): Send {
  const signal = stopped === undefined ? ctx.signal : AbortSignal.any([ctx.signal, stopped]);
  const bound = Math.min(most, statementTimeoutMs ?? most);
  return (request) => client.send(request, { signal, timeoutMs: Math.min(bound, ctx.deadline - Date.now()) });
}

async function open(ctx: OpenContext): Promise<OpenAnswer<ConsulSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    const { statementTimeoutMs, policy } = ctx;
    const readOnly = policy.refuseWrites || policy.readOnly;
    client = createClient(options, egress, readOnly);
    const version = await openServer(sender({ client, statementTimeoutMs }, ctx), client.shows);
    return {
      handle: {
        client,
        version,
        datacenter: options.datacenter,
        hasToken: options.token !== "",
        readOnly,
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

/** Does the work of a call that is not the editor's. */
async function call<T>(
  session: ConsulSession,
  ctx: CallContext,
  work: (send: Send) => Promise<T>,
  most?: number,
): Promise<T> {
  try {
    return await work(withinTotal(sender(session, ctx, most === undefined ? {} : { most }), CALL_TOTAL));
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
  session: ConsulSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
  total: Total,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const run = session.runs.start(runId);
    const { positions, readOnly } = session;
    const answer = await runStatement({
      send: withinTotal(sender(session, ctx, { stopped: run.signal }), total),
      stop: stopOf(run, ctx),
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

function tree(session: ConsulSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    switch (request.action) {
      case "containers":
        return { containers: [] };
      case "count":
        return { counts: await countObjects(send) };
      case "list":
        return { objects: await listObjects(send, request.kind) };
      case "describe":
        return { detail: describeObject(request.kind, request.path) };
      case "describeMany":
        return describeObjects(send, request.kind, request.limit);
    }
  });
}

/** `total`, the bound over the answers of one run, is a parameter for the tests alone. */
export function consulProviderImpl(total: Total = EDITOR_TOTAL): ProviderImpl<ConsulSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (send) => readHealth(send, session.version), HEALTH_MS),
    console: {
      execute: (session, request, ctx) => execute(session, request, ctx, total),
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) => call(session, ctx, (send) => readSource(send, path, kind)),
      keyScan: (session, request, ctx) => call(session, ctx, (send) => keyScanPage(send, request)),
    },
    monitoring: {
      panel: (session, request, ctx) =>
        call(session, ctx, async (send) => {
          if (request.panel === "overview") {
            const { version, datacenter, client } = session;
            return { overview: await readOverview(send, { version, datacenter, shows: client.shows }) };
          }
          // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
          throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
        }),
    },
    testConnection: {
      check: (session, ctx) => call(session, ctx, async (send) => ({ cautions: await checkCautions(send, session) })),
    },
  };
}
