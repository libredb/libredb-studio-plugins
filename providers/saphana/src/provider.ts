/**
 * The provider record of SAP HANA, over the server's own SQL protocol. This module holds the connection, the gates in
 * front of every statement and the one way a failure leaves; what a call does is in the module of its name.
 */
import type {
  CallContext,
  ExecuteAnswer,
  ExecuteRequest,
  OpenAnswer,
  OpenContext,
  ProviderImpl,
  TransactionAnswer,
  TransactionRequest,
} from "@libredb/provider-sdk/calls";
import { textAt } from "./catalog-text";
import { readConnectionOptions } from "./connection-options";
import { MalformedError, refusedBeforeSend, toThrown } from "./errors";
import { readHealth, readPanel } from "./monitoring";
import { type Catalog, readSource, readTree } from "./objects";
import { explain } from "./plan";
import { refuseWrite } from "./read-only";
import { queryRows, ReadBudget } from "./result";
import { Run } from "./run";
import { Session, type SessionFacts } from "./session";
import { type Lease, Sessions } from "./sessions";
import { checkStatement } from "./statement";
import { Transaction } from "./transaction";

export interface HanaConnection {
  readonly facts: SessionFacts;
  readonly defaultSchema: string;
  readonly sessions: Sessions;
  readonly transaction: Transaction;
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

/** The release this package was measured with. */
const MEASURED_MAJOR = 2;

/** The cautions of the connection: a certificate nobody checks, and a server of another release. */
function cautionsOf(ctx: OpenContext, version: string): NonNullable<OpenAnswer<HanaConnection>["cautions"]> {
  const major = /^\d{1,4}(?=\.)/.exec(version)?.[0];
  return [
    ...(ctx.tls?.mode === "require" ? [{ id: "unverified-tls" }] : []),
    ...(major === undefined || Number(major) === MEASURED_MAJOR
      ? []
      : [{ id: "unmeasured-release", values: { major: Number(major) } }]),
  ];
}

async function open(ctx: OpenContext): Promise<OpenAnswer<HanaConnection>> {
  try {
    const endpoint = readConnectionOptions(ctx);
    const { signal, socketEgress } = ctx;
    const readOnly = readOnlySentence(ctx);
    // The connection of the tree and the panels never writes, whatever the user's connection may do.
    const session = await Session.open(endpoint, socketEgress, signal, true);
    try {
      const asking = { session, signal, budget: new ReadBudget() };
      const [row] = await queryRows(asking, "SELECT CURRENT_SCHEMA, CURRENT_USER FROM DUMMY");
      if (row === undefined) throw new MalformedError();
      const sessions = new Sessions(endpoint, socketEgress, session, readOnly !== undefined);
      const cautions = cautionsOf(ctx, session.facts.version);
      return {
        handle: {
          facts: session.facts,
          defaultSchema: textAt(row, 0),
          sessions,
          transaction: new Transaction(sessions, readOnly !== undefined),
          runs: new Set(),
          named: new Map(),
          readOnly,
        },
        serverVersion: session.facts.version,
        engineUser: session.shown(textAt(row, 1)),
        ...(cautions.length > 0 ? { cautions } : {}),
        // The server writes a plan to a table, which its read-only transaction refuses.
        ...(readOnly === undefined
          ? {}
          : { refine: { explain: null, calls: { console: { execute: { honours: ["params"] } } } } }),
      };
    } catch (error) {
      session.close();
      throw error;
    }
  } catch (error) {
    throw toThrown(error);
  }
}

async function close({ runs, sessions, transaction }: HanaConnection): Promise<void> {
  await Promise.all(Array.from(runs, (run) => run.cancel()));
  transaction.leave();
  await sessions.close();
}

async function execute(connection: HanaConnection, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  const { sessions, transaction, readOnly } = connection;
  const { statement, scope } = request;
  try {
    checkStatement(statement);
    if (readOnly !== undefined) {
      const refusal = refuseWrite(statement);
      if (refusal !== undefined) throw refusedBeforeSend(`${refusal} ${readOnly}`);
    }
    if (request.plan === true) return await explain(sessions, statement, ctx);
    if (request.transaction !== true) {
      return await run(connection, request, ctx, (signal) => sessions.forStatement(scope, signal));
    }
    const answer = await run(connection, request, ctx, () => Promise.resolve(transaction.borrow()));
    return { ...answer, sessionState: transaction.state };
  } catch (error) {
    throw toThrown(error);
  }
}

async function run(
  { runs, named }: HanaConnection,
  { statement, params, page, scope, runId }: ExecuteRequest,
  ctx: CallContext,
  lend: (signal: AbortSignal) => Promise<Lease>,
): Promise<ExecuteAnswer> {
  if (runId !== undefined && named.has(runId)) {
    throw refusedBeforeSend("A statement of this name is already running on this connection.");
  }
  const started: Run = new Run(scope, ctx, () => {
    runs.delete(started);
    if (runId !== undefined) named.delete(runId);
  });
  runs.add(started);
  if (runId !== undefined) named.set(runId, started);
  return started.execute({ statement, page, ...(params === undefined ? {} : { params }) }, lend);
}

async function transact(
  { transaction }: HanaConnection,
  request: TransactionRequest,
  { signal }: CallContext,
): Promise<TransactionAnswer> {
  try {
    return await transaction.run(request, signal);
  } catch (error) {
    throw toThrown(error);
  }
}

/** Runs a read of the catalog on its connection. */
async function catalog<T>(
  { sessions, defaultSchema }: HanaConnection,
  { signal: caller }: CallContext,
  read: (catalog: Catalog) => Promise<T>,
): Promise<T> {
  try {
    return await sessions.catalog(caller, (session, signal) =>
      read({ session, signal, defaultSchema, budget: new ReadBudget() }),
    );
  } catch (error) {
    throw toThrown(error);
  }
}

export function hanaProviderImpl(): ProviderImpl<HanaConnection> {
  return {
    open,
    close,
    health: (connection, ctx) => catalog(connection, ctx, readHealth),
    console: {
      execute,
      async cancel({ named }, { runId }) {
        const running = named.get(runId);
        await running?.cancel();
        return { cancelled: running !== undefined };
      },
      async endScope({ runs, sessions }, { scope }) {
        await Promise.all([...runs].filter((each) => each.scope === scope).map((each) => each.cancel()));
        await sessions.endScope(scope);
        return { openTransaction: "none" };
      },
      transaction: transact,
    },
    objects: {
      tree: (connection, request, ctx) => catalog(connection, ctx, (on) => readTree(on, request)),
      source: (connection, { path, kind }, ctx) => catalog(connection, ctx, (on) => readSource(on, path, kind)),
    },
    monitoring: {
      panel: (connection, request, ctx) =>
        catalog(connection, ctx, (on) => readPanel(on, connection.facts.database, request)),
    },
  };
}
