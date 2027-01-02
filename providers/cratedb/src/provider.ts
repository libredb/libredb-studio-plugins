/**
 * CrateDB's provider record. This module holds the session, each call's time and the one way a failure leaves; what a
 * call asks for is in the module of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, the runs that are out
 * and what is known of missing shards. CrateDB keeps nothing between two requests of a session, so a close ends the
 * client, which stops the requests that are out and those that wait for a socket.
 *
 * A request ends at the earliest of its own bound, the connection's statement timeout and the call's deadline. How a
 * statement of the editor ends is in stop.ts.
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
import { type Client, createClient, type Send } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { type RunSession, runStatement } from "./execute";
import { createMissing } from "./missing";
import { readHealth, readOverview, readSessions, readTables } from "./monitoring";
import { countObjects, describeAll, describeOne, kindOf, listObjects, listSchemas } from "./objects";
import { readFacts, type ServerFacts } from "./opening";
import { createRuns } from "./runs";
import { readSource } from "./source";

/** The most an open's one request takes, and any other that is not the editor's, whatever the call allows. */
const OPEN_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;

export interface CratedbSession extends RunSession {
  readonly facts: ServerFacts;
  /** The schema the connection names. */
  readonly schema: string | undefined;
  readonly hasProof: boolean;
}

/** Sends a call's requests within its time. */
function sender(
  { client, statementTimeoutMs }: Pick<CratedbSession, "client" | "statementTimeoutMs">,
  { signal, deadline }: Pick<CallContext, "signal" | "deadline">,
  mostMs = REQUEST_TIMEOUT_MS,
): Send {
  const bound = Math.min(mostMs, statementTimeoutMs ?? mostMs);
  return (request) => client.send(request, { signal, timeoutMs: Math.min(bound, deadline - Date.now()) });
}

async function open(ctx: OpenContext): Promise<OpenAnswer<CratedbSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    client = createClient(options, egress);
    const { statementTimeoutMs, policy } = ctx;
    const facts = await readFacts(sender({ client, statementTimeoutMs }, ctx, OPEN_TIMEOUT_MS));
    return {
      handle: {
        client,
        // The version is told in three places, each in front of a user.
        facts: { ...facts, version: client.filtered(facts.version) },
        schema: options.schema,
        hasProof: options.hasProof,
        readOnly: policy.refuseWrites || policy.readOnly,
        runs: createRuns(),
        missing: createMissing(client),
        statementTimeoutMs,
      },
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that is not the editor's, whose answers are bounded together. */
async function call<T>(session: CratedbSession, ctx: CallContext, work: (send: Send) => Promise<T>): Promise<T> {
  try {
    return await work(withinTotal(sender(session, ctx)));
  } catch (error) {
    throw toThrown(error);
  }
}

async function execute(session: CratedbSession, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const answer = await runStatement(session, request, ctx);
    return { ...answer, executionTimeMs: Math.round(performance.now() - started) };
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(session: CratedbSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (send) => {
    if (request.action === "containers") return { containers: await listSchemas(send, session.facts.schema) };
    if (request.action === "describe") {
      return { detail: await describeOne(send, request.path, kindOf(request.kind)) };
    }
    const [schema = session.facts.schema] = request.container;
    if (request.action === "count") return { counts: await countObjects(send, schema) };
    const kind = kindOf(request.kind);
    if (request.action === "list") return { objects: await listObjects(send, schema, kind) };
    return describeAll(send, schema, { kind, limit: request.limit });
  });
}

function panel(
  session: CratedbSession,
  request: MonitoringPanelRequest,
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  const { client, facts } = session;
  return call<MonitoringPanelAnswer>(session, ctx, async (send) => {
    if (request.panel === "overview") return { overview: await readOverview(send, facts.version) };
    if (request.panel === "activeSessions") {
      return { activeSessions: await readSessions(send, request.limit, client.filtered) };
    }
    if (request.panel === "tables") return { tables: await readTables(send) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function cratedbProviderImpl(): ProviderImpl<CratedbSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (send) => readHealth(send, session.facts.version)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }, ctx) => ({ cancelled: await runs.cancel(runId, ctx.deadline) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) => call(session, ctx, (send) => readSource(send, path, kindOf(kind))),
    },
    monitoring: { panel },
    testConnection: {
      check: (session, ctx) =>
        call(session, ctx, async (send) => ({
          cautions: await checkCautions(send, { ...session, filtered: session.client.filtered }),
        })),
    },
  };
}
