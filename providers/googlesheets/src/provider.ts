/**
 * Google Sheets' provider record: the reads of the editor, the tree, and what the API states of the spreadsheet. This
 * module holds the session, each call's time and the one way a failure leaves; what a call asks for is in the module
 * of its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, what it holds of the
 * spreadsheet, and the runs that are out. Nothing it does writes, so a close ends all of them at once.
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
  type TreeAnswer,
  type TreeRequest,
} from "@libredb/provider-sdk/calls";
import type { HttpOrigin } from "@libredb/provider-sdk/net";
import { type Client, createClient, type Send } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { toThrown } from "./errors";
import { PageMemory, runStatement, type RunSession } from "./execute";
import { overviewOf, readHealth, VERSION } from "./monitoring";
import { countObjects, describeAll, describeOne, listObjects, type TreeScope } from "./objects";
import { API_HOST, TOKEN_HOST } from "./operations";
import { signalOf } from "./refresh";
import { Runs } from "./runs";
import { createSpreadsheets } from "./spreadsheets";

/** What a test puts in place of Google's two addresses; the published record takes none. */
export interface Replacements {
  readonly tokenOrigin?: HttpOrigin;
  readonly apiOrigin?: HttpOrigin;
}

const googles = (host: string): HttpOrigin => ({ scheme: "https", host, port: 443 });

async function open(ctx: OpenContext, replacements: Replacements): Promise<OpenAnswer<RunSession>> {
  const { tokenOrigin = googles(TOKEN_HOST), apiOrigin = googles(API_HOST) } = replacements;
  let client: Client | undefined;
  try {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx.connection);
    client = createClient({ options, origins: { token: tokenOrigin, api: apiOrigin }, egress });
    const spreadsheets = createSpreadsheets(client);
    // The key signs in, the API is enabled, and the file is shared and is a spreadsheet: all of it fails here.
    await spreadsheets.get(signalOf(ctx));
    const { statementTimeoutMs } = ctx;
    return {
      handle: { client, spreadsheets, runs: new Runs(), pages: new PageMemory(), statementTimeoutMs },
      serverVersion: VERSION,
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

async function close({ runs, spreadsheets, client }: RunSession): Promise<void> {
  runs.close();
  spreadsheets.close();
  client.close();
}

/** Does the work of a call that is no run. */
async function call<T>(
  { client, spreadsheets }: RunSession,
  { signal, deadline }: CallContext,
  work: (scope: TreeScope) => Promise<T>,
): Promise<T> {
  try {
    const send: Send = (request) => client.send(request, { signal, deadline });
    return await work({ spreadsheets, send, signal: signalOf({ signal, deadline }) });
  } catch (error) {
    throw toThrown(error);
  }
}

/** A result whose later rows fail as a call does. */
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
  session: RunSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const answer = await runStatement({ session, statement, page, runId, ctx });
    return {
      ...answer,
      results: answer.results.map(thrownFrom),
      executionTimeMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(session: RunSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (scope) => {
    switch (request.action) {
      case "containers":
        return { containers: [] };
      case "count":
        return { counts: await countObjects(scope, request.container) };
      case "list":
        return { objects: await listObjects(scope, request.container, request.kind) };
      case "describe":
        return { detail: await describeOne(scope, request.path) };
      case "describeMany":
        return describeAll(scope, request.container, request.kind, request.limit);
    }
  });
}

function panel(
  session: RunSession,
  { panel: name }: { readonly panel: string },
  ctx: CallContext,
): Promise<MonitoringPanelAnswer> {
  return call<MonitoringPanelAnswer>(session, ctx, async ({ spreadsheets, signal }) => {
    // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
    if (name !== "overview") throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
    const { spreadsheet } = await spreadsheets.get(signal);
    return { overview: overviewOf(spreadsheet, session.client) };
  });
}

export function googleSheetsProviderImpl(replacements: Replacements = {}): ProviderImpl<RunSession> {
  return {
    open: (ctx) => open(ctx, replacements),
    close,
    health: (session, ctx) => call(session, ctx, ({ send }) => readHealth(session.client, send)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: { tree },
    monitoring: { panel },
    // The open that came before has read the spreadsheet, and there is nothing of it to warn of.
    testConnection: { check: async () => ({ cautions: [] }) },
  };
}
