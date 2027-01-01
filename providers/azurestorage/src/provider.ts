/**
 * The provider record of Azure Storage: the tree, the editor's reads, the Keys panel, a blob as a file, and what the
 * account states of itself. This module holds the session, each call's time and the one way a failure leaves; what a
 * call asks for is in the module of its name.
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
  type ContentAnswer,
  type ContentRequest,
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
import { type ConnectionOptions, readConnectionOptions } from "./connection-options";
import { readBlob, statBlob } from "./content";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { runStatement } from "./execute";
import { scanKeys } from "./key-scan";
import { type Reached, reach, readHealth, readOverview } from "./monitoring";
import { blobIn } from "./names";
import { countKinds, describeAll, describeOne, listKind, readSource } from "./objects";
import { createPositions, type Positions } from "./positions";
import { createRuns, type Runs } from "./runs";

/** The most one request takes, whatever its call allows, and the most the first ones take, which Studio waits for. */
const REQUEST_TIMEOUT_MS = 30_000;
const OPEN_TIMEOUT_MS = 20_000;

export interface AzureSession extends Pick<ConnectionOptions, "signIn" | "only"> {
  readonly client: Client;
  readonly reached: Reached;
  readonly runs: Runs;
  readonly positions: Positions;
  readonly statementTimeoutMs: number | undefined;
}

interface Sending {
  /** Ends the requests beside the call's own signal. */
  readonly stopped?: AbortSignal;
  readonly most?: number;
  readonly opening?: boolean;
}

/** Sends a call's requests within its time, ended by the call or by `stopped`. */
function sender(
  { client, statementTimeoutMs }: Pick<AzureSession, "client" | "statementTimeoutMs">,
  ctx: CallContext,
  { stopped, most = REQUEST_TIMEOUT_MS, opening = false }: Sending = {},
): Send {
  const signal = stopped === undefined ? ctx.signal : AbortSignal.any([ctx.signal, stopped]);
  const left = () => ctx.deadline - Date.now();
  const whole = left();
  const bound = Math.min(most, statementTimeoutMs ?? Number.POSITIVE_INFINITY);
  return (request, withinMs = Number.POSITIVE_INFINITY) => {
    const timeoutMs = Math.min(bound, left(), withinMs);
    return client.send(request, { signal, timeoutMs, callMs: Math.min(bound, whole), opening });
  };
}

async function open(ctx: OpenContext): Promise<OpenAnswer<AzureSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    client = createClient(options, egress);
    const { statementTimeoutMs } = ctx;
    const { signIn, only } = options;
    const send = sender({ client, statementTimeoutMs }, ctx, { most: OPEN_TIMEOUT_MS, opening: true });
    const reached = await reach(send, only);
    const session = { client, signIn, only, reached, runs: createRuns(), positions: createPositions() };
    return { handle: { ...session, statementTimeoutMs }, serverVersion: reached.server };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that reads nothing for the editor, whose answers are bounded together. */
async function call<T>(session: AzureSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> {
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
  session: AzureSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  const { signIn, positions } = session;
  try {
    const run = session.runs.start(runId);
    const send = sender(session, ctx, { stopped: run.signal });
    const ofKeyRange = signIn.method === "sas" && signIn.sas.ofKeyRange;
    const answer = await runStatement({ send, positions, run, statement, page, ofKeyRange });
    return {
      ...answer,
      results: answer.results.map(thrownFrom),
      executionTimeMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(session: AzureSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  const { only } = session;
  return call<TreeAnswer>(session, ctx, async (send) => {
    switch (request.action) {
      case "containers":
        return { containers: [] };
      case "count":
        return { counts: await countKinds(send, only) };
      case "list":
        return { objects: await listKind(send, request.kind, only) };
      case "describe":
        return { detail: await describeOne(send, request.kind, request.path) };
      case "describeMany":
        return describeAll(send, request.kind, request.limit, only);
    }
  });
}

function content(session: AzureSession, request: ContentRequest, ctx: CallContext): Promise<ContentAnswer> {
  return call<ContentAnswer>(session, ctx, async (send) => {
    const address = blobIn(request.path);
    return request.action === "stat" ? statBlob(send, address) : readBlob(send, address, request);
  });
}

function panel(session: AzureSession, name: string, ctx: CallContext): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    if (name === "overview") return { overview: await readOverview(send, session.reached.server, session.only) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function azureStorageProviderImpl(): ProviderImpl<AzureSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (send) => readHealth(send, session.only)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (session, { kind, path }, ctx) => call(session, ctx, (send) => readSource(send, kind, path)),
      keyScan: (session, request, ctx) => call(session, ctx, (send) => scanKeys(send, request, session.only)),
      content,
    },
    monitoring: { panel: (session, request, ctx) => panel(session, request.panel, ctx) },
    testConnection: {
      check: async ({ signIn, reached }) => ({ cautions: checkCautions(signIn, reached, Date.now()) }),
    },
  };
}
