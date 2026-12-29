/**
 * SurrealDB's provider record. This module holds the session, each call's time and the one way a failure leaves; what a
 * call asks for is in the module of its name.
 *
 * A session is one open: its client, whose one channel dials through the open's egress service, and the runs that are
 * out. Every request signs in and names its place, so no state of a session is on the server. The driver is reached
 * through one literal `import("./wire")` at the open, so importing the package's entry loads no gRPC code.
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
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import { withinTotal } from "./answer-total";
import { checkCautions } from "./cautions";
import { createEnding, type Ending } from "./ending";
import { toThrown } from "./errors";
import { type RunSession, runStatement } from "./execute";
import type { Client, Send } from "./grpc-client";
import { readHealth, readOverview } from "./monitoring";
import { countObjects, describeAll, describeOne, kindOf, listContainers, listObjects } from "./objects";
import { readServer, type ServerVersion } from "./opening";
import { createRuns } from "./runs";
import { readSource } from "./source";

/** The most one request takes that is not the editor's, whatever its call allows. */
const REQUEST_TIMEOUT_MS = 30_000;

export interface SurrealdbSession extends RunSession {
  readonly version: ServerVersion;
  /** The name a password signs in with; empty for a token. */
  readonly user: string;
  /** Whether the server asks the permissions of tables and fields of this user: it asks none of a root user. */
  readonly asksPermissions: boolean;
}

type Timed = Pick<RunSession, "statementTimeoutMs">;

/** The end of one request of a call. */
function endingOf({ statementTimeoutMs }: Timed, ctx: CallContext, bound = REQUEST_TIMEOUT_MS): Ending {
  return createEnding(ctx, Math.min(bound, statementTimeoutMs ?? bound, ctx.deadline - Date.now()));
}

/** Sends a call's requests within its time. */
const sender =
  (client: Client, timed: Timed, ctx: CallContext): Send =>
  (request, part) =>
    client.whole(request, endingOf(timed, ctx, part?.timeoutMs), part);

async function open(ctx: OpenContext): Promise<OpenAnswer<SurrealdbSession>> {
  let client: Client | undefined;
  try {
    const wire = await import("./wire");
    const options = wire.readConnectionOptions(ctx);
    client = wire.createClient(options);
    const { statementTimeoutMs, policy } = ctx;
    const timed = { statementTimeoutMs };
    const version = await readServer(client, () => endingOf(timed, ctx), sender(client, timed, ctx));
    const { scope, heldTo, signIn, user } = options;
    return {
      handle: {
        client,
        version,
        readOnlyBlock: version.readOnlyBlock,
        readOnly: policy.refuseWrites || policy.readOnly,
        runs: createRuns(),
        scope,
        heldTo,
        token: signIn === "token",
        user,
        asksPermissions: signIn !== "root",
        statementTimeoutMs,
      },
      serverVersion: version.text,
      ...(user === "" ? {} : { engineUser: user }),
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that is not the editor's, whose answers are bounded together. */
async function call<T>(session: SurrealdbSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> {
  try {
    return await work(withinTotal(sender(session.client, session, ctx)));
  } catch (error) {
    throw toThrown(error);
  }
}

async function execute(session: SurrealdbSession, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const answer = await runStatement(session, request, ctx);
    return { ...answer, executionTimeMs: Math.round(performance.now() - started) };
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(session: SurrealdbSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    switch (request.action) {
      case "containers":
        return listContainers(send, session, request.parent);
      case "count":
        return { counts: await countObjects(send, request.container) };
      case "list":
        return { objects: await listObjects(send, request.container, kindOf(request.kind)) };
      case "describe":
        return { detail: await describeOne(send, request.path, kindOf(request.kind), session) };
      case "describeMany":
        return describeAll(send, request.container, { kind: kindOf(request.kind), limit: request.limit });
    }
  });
}

function panel(
  session: SurrealdbSession,
  request: MonitoringPanelRequest,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    if (request.panel === "overview") {
      return { overview: await readOverview(send, session.version.text, session.scope) };
    }
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function surrealdbProviderImpl(): ProviderImpl<SurrealdbSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (send) => readHealth(send, session.version.text)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) => call(session, ctx, (send) => readSource(send, path, kindOf(kind))),
    },
    monitoring: { panel },
    testConnection: {
      check: (session, ctx) => call(session, ctx, async (send) => ({ cautions: await checkCautions(send, session) })),
    },
  };
}
