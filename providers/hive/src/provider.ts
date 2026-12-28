/**
 * The provider record of Apache Hive and Apache Impala, over HiveServer2's Thrift service. This module holds the
 * connection, the read-only gate in front of every statement and the one way a failure leaves; what a call does is in
 * the module of its name.
 *
 * No server here has a read-only setting for a session, so on a read-only connection the package sends only what
 * `read-only.ts` can tell is a read.
 */
import type {
  CallContext,
  ExecuteAnswer,
  ExecuteRequest,
  HealthInfo,
  OpenAnswer,
  OpenContext,
  ProviderImpl,
  TreeAnswer,
  TreeRequest,
} from "@libredb/provider-sdk/calls";
import { DEFAULT_DATABASE, type HiveEndpoint, readConnectionOptions } from "./connection-options";
import { HiveError, refusedBeforeSend, toThrown } from "./errors";
import {
  type Catalog,
  countObjects,
  describeObject,
  describeObjects,
  hasDatabase,
  listContainers,
  listObjects,
  readSource,
} from "./objects";
import { ReadBudget } from "./operation";
import { olderMajor, type Product, productOf } from "./product";
import { refuseWrite } from "./read-only";
import { Run } from "./run";
import { databaseMissing, quoted } from "./server-failure";
import { Session } from "./session";
import { Sessions } from "./sessions";
import { sentText } from "./statement";
import { getInfo, INFO } from "./thrift/messages";

export interface HiveConnection {
  readonly endpoint: HiveEndpoint;
  readonly product: Product;
  readonly sessions: Sessions;
  /** The statements whose results are not closed yet, and the ones among them Studio gave a name. */
  readonly runs: Set<Run>;
  readonly named: Map<string, Run>;
  /** Why writes are refused, on a read-only connection. */
  readonly readOnly: string | undefined;
}

function readOnlySentence({ policy, seedId }: OpenContext): string | undefined {
  if (policy.refuseWrites) {
    return seedId === undefined
      ? "This connection is read-only: turn off Read-only in its settings to write."
      : "This connection is read-only (set in the operator's seed file).";
  }
  return policy.readOnly ? "This run opens the connection read-only (agent execution profile)." : undefined;
}

async function readInfo(session: Session, info: number, signal: AbortSignal): Promise<string> {
  return (await session.ask(getInfo(session.handle, info), signal)).text ?? "";
}

function cautionsOf(ctx: OpenContext, product: Product): OpenAnswer<HiveConnection>["cautions"] {
  const major = olderMajor(product);
  return [
    ...(ctx.tls?.mode === "require" ? [{ id: "unverified-tls" }] : []),
    ...(major === undefined ? [] : [{ id: "older-release", values: { major } }]),
  ];
}

async function open(ctx: OpenContext): Promise<OpenAnswer<HiveConnection>> {
  try {
    const endpoint = readConnectionOptions(ctx);
    const { signal, socketEgress } = ctx;
    const session = await Session.open(endpoint, socketEgress, signal);
    try {
      const name = await readInfo(session, INFO.product, signal);
      // The name is only compared and shown nowhere, so it is read as it came: a password can be a part of it.
      const version = quoted(await readInfo(session, INFO.version, signal), session.forms);
      const product = productOf(endpoint.engine, name, version);
      // The default database is always there, though a user may not be shown it.
      if (endpoint.database !== DEFAULT_DATABASE && !(await hasDatabase(session, endpoint.database, signal))) {
        throw databaseMissing(endpoint.database);
      }
      const cautions = cautionsOf(ctx, product);
      return {
        handle: {
          endpoint,
          product,
          sessions: new Sessions(endpoint, socketEgress, session),
          runs: new Set(),
          named: new Map(),
          readOnly: readOnlySentence(ctx),
        },
        serverVersion: product.version,
        engineUser: endpoint.user,
        ...(cautions?.length ? { cautions } : {}),
      };
    } catch (error) {
      await session.end();
      // Kyuubi opens a session before its engine looks for the database, so the first call is what fails.
      if (error instanceof HiveError && error.facts.engineCode === "SCHEMA_NOT_FOUND") {
        throw databaseMissing(endpoint.database);
      }
      throw error;
    }
  } catch (error) {
    throw toThrown(error);
  }
}

async function close({ runs, sessions }: HiveConnection): Promise<void> {
  await Promise.all([...runs].map((run) => run.cancel()));
  await sessions.close();
}

async function execute(
  connection: HiveConnection,
  { statement, scope, runId, page }: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const { endpoint, sessions, runs, named, readOnly } = connection;
  try {
    const text = sentText(endpoint.engine, statement);
    // The text that is read is the text that is sent.
    const refusal = readOnly === undefined ? undefined : refuseWrite(text);
    if (refusal !== undefined) throw refusedBeforeSend(`${refusal} ${readOnly}`);
    if (runId !== undefined && named.has(runId)) {
      throw refusedBeforeSend("A statement of this name is already running on this connection.");
    }
    const run: Run = new Run(sessions, endpoint.engine, scope, ctx, () => {
      runs.delete(run);
      if (runId !== undefined) named.delete(runId);
    });
    runs.add(run);
    if (runId !== undefined) named.set(runId, run);
    return await run.execute(text, page);
  } catch (error) {
    throw toThrown(error);
  }
}

/** Runs a read of the catalog on its session. */
async function catalog<T>(
  { endpoint, product, sessions }: HiveConnection,
  { signal, deadline }: CallContext,
  read: (catalog: Catalog) => Promise<T>,
): Promise<T> {
  try {
    return await sessions.catalog(signal, (session) =>
      read({ session, product, signal, deadline, database: endpoint.database, budget: new ReadBudget() }),
    );
  } catch (error) {
    throw toThrown(error);
  }
}

async function tree(connection: HiveConnection, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return catalog(connection, ctx, async (on): Promise<TreeAnswer> => {
    switch (request.action) {
      case "containers":
        return { containers: await listContainers(on) };
      case "count":
        return { counts: await countObjects(on, request.container) };
      case "list":
        return { objects: await listObjects(on, request.container, request.kind) };
      case "describe":
        return { detail: await describeObject(on, request.path, request.kind) };
      case "describeMany":
        return describeObjects(on, request.container, request.kind, request.limit);
    }
  });
}

function health(connection: HiveConnection, ctx: CallContext): Promise<HealthInfo> {
  return catalog(connection, ctx, async ({ session, product, signal }) => {
    const started = performance.now();
    await readInfo(session, INFO.version, signal);
    return {
      databaseSize: "N/A",
      cacheHitRatio: "N/A",
      slowQueries: [],
      activeSessions: [],
      description: product.description,
      roundTripMs: Math.round(performance.now() - started),
    };
  });
}

export function hiveProviderImpl(): ProviderImpl<HiveConnection> {
  return {
    open,
    close,
    health,
    console: {
      execute,
      async cancel({ named }, { runId }) {
        const run = named.get(runId);
        await run?.cancel();
        return { cancelled: run !== undefined };
      },
      async endScope({ runs, sessions }, { scope }) {
        await Promise.all([...runs].filter((run) => run.scope === scope).map((run) => run.cancel()));
        await sessions.endScope(scope);
        return { openTransaction: "none" };
      },
    },
    objects: {
      tree,
      source: (connection, { path, kind }, ctx) => catalog(connection, ctx, (on) => readSource(on, path, kind)),
    },
  };
}
