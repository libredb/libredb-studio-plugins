/**
 * The provider record of LDAP: searches written as `ldapsearch` writes them, the entries in the key browser and the
 * schema in the tree. This module holds the session, each call's time and the one way a failure leaves; what a call
 * asks for is in the module of its name.
 *
 * A session is one open: its client, which dials through the open's egress service, what the server told of itself,
 * the runs that are out and the results that go on. A close ends every connection, and with it every request.
 *
 * A call ends at the earliest of its own deadline and the connection's statement timeout, counted from its start, and a
 * request of it at 60 seconds as well. The later rows of a result are asked for within the time of the execute call.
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
import { checkCautions } from "./cautions";
import { type CallTime, type Client, createClient, type Reader } from "./client";
import { readConnectionOptions } from "./connection-options";
import { toThrown } from "./errors";
import { runStatement } from "./execute";
import { keyScanPage } from "./key-scan";
import { createKeptLevel, type KeptLevel } from "./level";
import { readHealth, readOverview } from "./monitoring";
import { countObjects, describeObject, describeObjects, listObjects } from "./objects";
import { createPositions, type Positions } from "./positions";
import { readRoot, type Root } from "./root";
import { createRuns, type Runs } from "./runs";
import { createSchemaHolder, type SchemaHolder } from "./schema";
import { readSource } from "./source";

export interface LdapSession {
  readonly client: Client;
  /** What the server told of itself as the session was opened. */
  readonly root: Root;
  readonly schema: SchemaHolder;
  readonly level: KeptLevel;
  readonly runs: Runs;
  readonly positions: Positions;
  readonly statementTimeoutMs: number | undefined;
}

/** The time of a call from now on. Its sentence names the bound that ends it, whatever a request of it had left. */
function timeOf(signal: AbortSignal, deadline: number, statementTimeoutMs: number | undefined): CallTime {
  const until = Date.now() + (statementTimeoutMs ?? Number.POSITIVE_INFINITY);
  if (statementTimeoutMs === undefined || until >= deadline) {
    return { signal, until: deadline, late: "The server did not answer within the time of the call." };
  }
  const seconds = (statementTimeoutMs / 1_000).toLocaleString("en-US");
  return { signal, until, late: `The server did not answer within the statement timeout of ${seconds} s.` };
}

async function open(ctx: OpenContext): Promise<OpenAnswer<LdapSession>> {
  let client: Client | undefined;
  try {
    client = createClient(readConnectionOptions(ctx), ctx.socketEgress);
    const root = await readRoot(client.reader(timeOf(ctx.signal, ctx.deadline, undefined)));
    return {
      handle: {
        client,
        root,
        schema: createSchemaHolder(root),
        level: createKeptLevel(),
        runs: createRuns(),
        positions: createPositions(),
        statementTimeoutMs: ctx.statementTimeoutMs,
      },
    };
  } catch (error) {
    client?.close();
    throw toThrown(error);
  }
}

/** Does the work of a call that is not the editor's. */
async function call<T>(
  { client, statementTimeoutMs }: LdapSession,
  ctx: CallContext,
  work: (reader: Reader) => Promise<T>,
): Promise<T> {
  try {
    return await work(client.reader(timeOf(ctx.signal, ctx.deadline, statementTimeoutMs)));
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
  { client, root, schema, runs, positions, statementTimeoutMs }: LdapSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  try {
    const run = runs.start(runId);
    const signal = AbortSignal.any([ctx.signal, run.signal]);
    const reader = client.reader(timeOf(signal, ctx.deadline, statementTimeoutMs));
    const answer = await runStatement({ reader, root, schema, positions, run, statement, page });
    return {
      ...answer,
      results: answer.results.map(thrownFrom),
      executionTimeMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

function tree(session: LdapSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return call<TreeAnswer>(session, ctx, async (reader) => {
    const { schema } = session;
    switch (request.action) {
      case "containers":
        return { containers: [] };
      case "count":
        return { counts: await countObjects(schema, reader) };
      case "list":
        return { objects: await listObjects(schema, reader, request.kind) };
      case "describe":
        return { detail: await describeObject(schema, reader, request.kind, request.path) };
      case "describeMany":
        return describeObjects(schema, reader, request.kind, request.limit);
    }
  });
}

export function ldapProviderImpl(): ProviderImpl<LdapSession> {
  return {
    open,
    close: async ({ client, positions }) => {
      positions.clear();
      client.close();
    },
    health: (session, ctx) => call(session, ctx, (reader) => readHealth(reader, session.root)),
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: runs.cancel(runId) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) =>
        call(session, ctx, (reader) => readSource(reader, session.schema, path, kind)),
      keyScan: (session, request, ctx) =>
        call(session, ctx, (reader) => keyScanPage(reader, session.root, session.level, request)),
    },
    monitoring: {
      panel: (session, request, ctx) =>
        call(session, ctx, async (reader) => {
          if (request.panel === "overview") return { overview: await readOverview(reader, session.root) };
          // The host sends only a panel the manifest offers, so another one is a caller that skipped that check.
          throw new CallRefusalError([{ rule: "request-panel-not-offered", pointer: "/panel" }]);
        }),
    },
    testConnection: {
      check: (session, ctx) =>
        call(session, ctx, async (reader) => ({ cautions: await checkCautions(reader, session.root) })),
    },
  };
}
