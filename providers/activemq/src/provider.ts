/**
 * The package's provider record: the objects of a broker, the editor's commands, and what the broker states of itself.
 * This module holds the session, each call's time and the one way a failure leaves; what a call asks for is in the
 * module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, and the runs that are
 * out. A close ends the client, which stops the requests that are out and those that wait for a socket.
 *
 * A request ends at the earliest of its own bound, the connection's statement timeout and the call's deadline, and with
 * the call, the session or a cancel.
 */
import {
  type CallContext,
  CallRefusalError,
  type ExecuteAnswer,
  type ExecuteRequest,
  type HealthInfo,
  type MonitoringPanelAnswer,
  type OpenAnswer,
  type OpenContext,
  type ProviderImpl,
  sparseRowsSource,
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import { BOUNDS } from "./bounds";
import { checkCautions } from "./cautions";
import { type Ask, type Client, createClient, valueOf } from "./client";
import { readCommand } from "./command";
import { readConnectionOptions } from "./connection-options";
import { type Dialect, DIALECTS } from "./dialect";
import { requireEgress } from "./egress";
import { refusedBeforeSend, toThrown } from "./errors";
import { countObjects, describeObject, describeObjects, listObjects, readSource } from "./objects";
import type { Opened } from "./open";
import type { EngineId } from "./product";
import { createRuns, type Runs } from "./runs";
import type { Bridge } from "./table";

export interface ActivemqSession extends Opened {
  readonly client: Client;
  readonly dialect: Dialect;
  readonly runs: Runs;
  readonly statementTimeoutMs: number | undefined;
}

/** Sends a call's requests within its time, ended by the call or by `stopped`. */
function asker(
  { client, statementTimeoutMs }: Pick<ActivemqSession, "client" | "statementTimeoutMs">,
  ctx: CallContext,
  stopped?: AbortSignal,
): Ask {
  const signal = stopped === undefined ? ctx.signal : AbortSignal.any([ctx.signal, stopped]);
  const left = () => ctx.deadline - Date.now();
  const most = Math.min(BOUNDS.requestMs, statementTimeoutMs ?? Number.POSITIVE_INFINITY);
  const whole = Math.min(most, left());
  return (...requests) => client.ask(requests, { signal, timeoutMs: Math.min(most, left()), callMs: whole });
}

/** Asks for the broker's name and version, which only a user it takes is told. */
async function readOpened({ opening }: Dialect, ask: Ask): Promise<Opened> {
  const [reply] = await ask(opening.request());
  return opening.read(valueOf(reply));
}

async function open(ctx: OpenContext): Promise<OpenAnswer<ActivemqSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    // The host opens the engines of the manifest alone, which are the two of the table.
    const dialect = DIALECTS[ctx.engine as EngineId];
    client = createClient(readConnectionOptions(ctx, dialect.product), egress);
    const { statementTimeoutMs } = ctx;
    const opened = await readOpened(dialect, asker({ client, statementTimeoutMs }, ctx));
    return {
      handle: { ...opened, client, dialect, runs: createRuns(), statementTimeoutMs },
      serverVersion: opened.version,
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call, whose failures leave as the SDK's. */
async function call<T>(session: ActivemqSession, ctx: CallContext, work: (bridge: Bridge) => Promise<T>): Promise<T> {
  try {
    return await work({ broker: session.broker, ask: asker(session, ctx) });
  } catch (error) {
    throw toThrown(error);
  }
}

async function execute(
  session: ActivemqSession,
  { statement, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  const { dialect, broker, runs } = session;
  try {
    const command = readCommand(statement, dialect.product);
    if ("refusal" in command) throw refusedBeforeSend(command.refusal);
    const run = runs.start(runId);
    try {
      const { columns, rows, notices } = await dialect.run({ broker, ask: asker(session, ctx, run.signal) }, command);
      return {
        results: [
          sparseRowsSource(
            columns.map(({ name }) => ({ name })),
            rows,
            rows.length,
          ),
        ],
        warnings: notices.map((message) => ({ message })),
        pageApplied: false,
        executionTimeMs: Math.round(performance.now() - started),
      };
    } finally {
      run.end();
    }
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(session: ActivemqSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  const { dialect } = session;
  return call<TreeAnswer>(session, ctx, async (bridge) => {
    switch (request.action) {
      case "containers":
        return { containers: [] };
      case "count":
        return { counts: await countObjects(dialect, bridge) };
      case "list":
        return { objects: await listObjects(dialect, bridge, request.kind) };
      case "describe":
        return { detail: describeObject(dialect, request.kind, request.path) };
      case "describeMany":
        return describeObjects(dialect, bridge, request.kind, request.limit);
    }
  });
}

function panel(session: ActivemqSession, name: string, ctx: CallContext): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (bridge) => {
    if (name === "overview") return { overview: await session.dialect.overview(bridge, session.version) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

function health(session: ActivemqSession, ctx: CallContext): Promise<HealthInfo> {
  return call(session, ctx, async ({ ask }) => {
    const started = performance.now();
    const { version } = await readOpened(session.dialect, ask);
    return {
      databaseSize: "N/A",
      cacheHitRatio: "N/A",
      slowQueries: [],
      activeSessions: [],
      description: `${session.dialect.product.name} ${version}`,
      roundTripMs: Math.round(performance.now() - started),
    };
  });
}

export function activemqProviderImpl(): ProviderImpl<ActivemqSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health,
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (session, { kind, path }, ctx) =>
        call(session, ctx, (bridge) => readSource(session.dialect, bridge, kind, path)),
    },
    monitoring: { panel: (session, request, ctx) => panel(session, request.panel, ctx) },
    testConnection: {
      check: (session, ctx) =>
        call(session, ctx, async (bridge) => ({
          cautions: await checkCautions(session.dialect, bridge, session.version),
        })),
    },
  };
}
