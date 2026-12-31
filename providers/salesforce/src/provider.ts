/**
 * Salesforce's provider record: the user's queries, the org's objects, and how many of its API calls are used. This
 * module holds the session, each call's time and the one way a failure leaves; what a call asks for is in the module
 * of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, the runs that are out,
 * the pages a result can go on from and what is known of the objects. A close ends all of them.
 *
 * The open asks for a token and for nothing else, since every other request but one is one of the org's API calls.
 */
import {
  type CallContext,
  CallRefusalError,
  type ExecuteAnswer,
  type ExecuteRequest,
  type MonitoringPanelAnswer,
  type OpenAnswer,
  type OpenContext,
  type ProviderImpl,
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import type { HttpOrigin } from "@libredb/provider-sdk/net";
import { type Client, createClient, type RequestBounds, type Send } from "./client";
import { readConnectionOptions } from "./connection-options";
import { type CallSends, createDescribes, type Describes } from "./describes";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { runStatement } from "./execute";
import { checkConnection, readHealth, readOverview, SERVER_VERSION } from "./monitoring";
import { answerTree, readSource } from "./objects";
import { createPositions, type Positions } from "./positions";
import { createRuns, type Runs } from "./runs";

export interface SalesforceSession {
  readonly client: Client;
  readonly describes: Describes;
  readonly runs: Runs;
  readonly positions: Positions;
  readonly statementTimeoutMs: number | undefined;
}

/** What a test puts in place of the address a connection names; the published record takes none. */
export interface Replacements {
  readonly origin?: HttpOrigin;
}

async function open(ctx: OpenContext, { origin }: Replacements): Promise<OpenAnswer<SalesforceSession>> {
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const read = readConnectionOptions(ctx.connection);
    client = createClient({ options: origin === undefined ? read : { ...read, origin, tls: null }, egress });
    await client.signIn(ctx);
    const { send, usage } = client;
    return {
      handle: {
        client,
        describes: createDescribes({ askList: send, usage }),
        runs: createRuns(),
        positions: createPositions(),
        statementTimeoutMs: ctx.statementTimeoutMs,
      },
      serverVersion: SERVER_VERSION,
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that runs no query. */
async function call<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toThrown(error);
  }
}

const sender =
  ({ client }: SalesforceSession, bounds: RequestBounds): Send =>
  (request) =>
    client.send(request, bounds);

const sendsOf = (session: SalesforceSession, ctx: CallContext): CallSends => ({
  send: sender(session, ctx),
  sendInParts: (request) => session.client.sendInParts(request, ctx),
  signal: ctx.signal,
});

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
  session: SalesforceSession,
  { statement: text, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  const { client, runs, positions, statementTimeoutMs } = session;
  return call(async () => {
    const run = runs.start(runId);
    const signal = AbortSignal.any([ctx.signal, run.signal]);
    const sendFor =
      (statement: string): Send =>
      (request) => {
        const most = statementTimeoutMs === undefined ? ctx.deadline : Date.now() + statementTimeoutMs;
        return client.send(request, { signal, deadline: Math.min(ctx.deadline, most), statement });
      };
    const answer = await runStatement({ sendFor, positions, run, statement: text, page, usage: client.usage });
    return {
      ...answer,
      results: answer.results.map(thrownFrom),
      executionTimeMs: Math.round(performance.now() - started),
    };
  });
}

function panel(session: SalesforceSession, name: string, ctx: CallContext): Promise<MonitoringPanelAnswer> {
  return call(async () => {
    if (name === "overview") return { overview: await readOverview(session.client, sender(session, ctx)) };
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
  });
}

export function salesforceProviderImpl(replacements: Replacements = {}): ProviderImpl<SalesforceSession> {
  return {
    open: (ctx) => open(ctx, replacements),
    async close({ client, describes }) {
      describes.close();
      client.close();
    },
    health: (session, ctx) => call(() => readHealth(sender(session, ctx))),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: {
      tree: (session, request, ctx) => call(() => answerTree(session.describes, request, sendsOf(session, ctx))),
      source: (session, { path, kind }, ctx) =>
        call(() => readSource(session.describes, path, kind, sendsOf(session, ctx))),
    },
    monitoring: { panel: (session, request, ctx) => panel(session, request.panel, ctx) },
    testConnection: {
      check: (session, ctx) =>
        call(async () => ({ cautions: await checkConnection(session.client, sender(session, ctx)) })),
    },
  };
}
