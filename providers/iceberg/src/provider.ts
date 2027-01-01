/**
 * The provider record of Iceberg: the metadata of one REST catalog. This module holds the session, each call's time and
 * the one way a failure leaves; what a call asks for is in the module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, the runs that are out
 * and the pages a result can go on from. A close ends the client, which stops the requests that are out and those that
 * wait for a socket.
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
import { CALL_TOTAL, EDITOR_TOTAL, type Total, withinTotal } from "./answer-total";
import { checkCautions } from "./cautions";
import { type Client, createClient, type Send } from "./client";
import { type ConnectionOptions, readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { IcebergError, toThrown } from "./errors";
import { runStatement } from "./execute";
import { readHealth } from "./health";
import { countObjects, describeObject, describeObjects, listObjects, type TreeScope } from "./objects";
import { openCatalog, type Opened } from "./opening";
import { createPositions, type Positions } from "./positions";
import { createRuns, type Runs } from "./runs";
import { readSource } from "./source";
import { walk } from "./walk";

/** The most one request takes, whatever its call allows, and the most the one of the health takes. */
const REQUEST_MS = 30_000;
const HEALTH_MS = 5_000;

export interface IcebergSession extends Opened, Pick<ConnectionOptions, "warehouse" | "namespace"> {
  readonly client: Client;
  readonly hasSignIn: boolean;
  readonly runs: Runs;
  readonly positions: Positions;
  readonly statementTimeoutMs: number | undefined;
}

interface Sending {
  /** Ends the requests beside the call's own signal. */
  readonly stopped?: AbortSignal;
  readonly most?: number;
}

/** Sends a call's requests within its time. */
function sender(
  { client, statementTimeoutMs }: Pick<IcebergSession, "client" | "statementTimeoutMs">,
  ctx: CallContext,
  { stopped, most = REQUEST_MS }: Sending = {},
): Send {
  const signal = stopped === undefined ? ctx.signal : AbortSignal.any([ctx.signal, stopped]);
  const bound = Math.min(most, statementTimeoutMs ?? most);
  let asked = 0;
  return async (request) => {
    const left = ctx.deadline - Date.now();
    asked += 1;
    try {
      return await client.send(request, { signal, timeoutMs: Math.min(bound, left) });
    } catch (error) {
      // The time that was left to this request says nothing of the server.
      if (error instanceof IcebergError && error.kind === "timeout" && left < bound && asked > 1) {
        throw new IcebergError("timeout", `The time of this call was over after ${asked} requests to the catalog.`);
      }
      throw error;
    }
  };
}

const scopeOf = ({ client, config }: IcebergSession, send: Send): TreeScope => ({
  send,
  canAsk: client.canAsk,
  listsViews: config.listsViews,
});

async function open(ctx: OpenContext): Promise<OpenAnswer<IcebergSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    const { statementTimeoutMs } = ctx;
    const { warehouse, namespace, signIn } = options;
    client = createClient(options, egress);
    const opened = await openCatalog(sender({ client, statementTimeoutMs }, ctx), client.use, options);
    return {
      handle: {
        ...opened,
        client,
        warehouse,
        namespace,
        hasSignIn: signIn.kind !== "none",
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

/** Does the work of a call that is not the editor's. */
async function call<T>(
  session: IcebergSession,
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

async function execute(
  session: IcebergSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
  total: Total,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const run = session.runs.start(runId);
    const send = withinTotal(sender(session, ctx, { stopped: run.signal }), total);
    const answer = await runStatement({
      ...scopeOf(session, send),
      positions: session.positions,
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

function tree(session: IcebergSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    const scope = scopeOf(session, send);
    switch (request.action) {
      case "containers": {
        // There is one level, so nothing stands below a container.
        if (request.parent !== undefined) return { containers: [] };
        const { namespace, mayList } = session;
        // Where the opening was refused the list, Test Connection says so.
        const isEmpty = namespace === undefined && !mayList;
        return { containers: isEmpty ? [] : await walk({ ...scope, namespace }) };
      }
      case "count":
        return { counts: await countObjects(scope, request.container) };
      case "list":
        return { objects: await listObjects(scope, request.container, request.kind) };
      case "describe":
        return { detail: await describeObject(scope, request.path, request.kind) };
      case "describeMany":
        return describeObjects(scope, request.container, request.kind, request.limit);
    }
  });
}

/** `total`, the bound over the answers of one run, is a parameter for the tests alone. */
export function icebergProviderImpl(total: Total = EDITOR_TOTAL): ProviderImpl<IcebergSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (send) => readHealth(send, session), HEALTH_MS),
    console: {
      execute: (session, request, ctx) => execute(session, request, ctx, total),
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) => call(session, ctx, (send) => readSource(send, path, kind)),
    },
    testConnection: {
      check: (session, ctx) => call(session, ctx, async (send) => ({ cautions: await checkCautions(send, session) })),
    },
  };
}
