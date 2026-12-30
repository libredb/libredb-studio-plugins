/**
 * The provider record of CUBRID, over the protocol of the server's broker. This module holds the connection, the gates in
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
import { type CubridEndpoint, readConnectionOptions } from "./connection-options";
import { refusedBeforeSend, toThrown } from "./errors";
import { type About, readHealth, readPanel } from "./monitoring";
import { type Catalog, readTree } from "./objects";
import { explain } from "./plan";
import { refuseWrite } from "./read-only";
import { ReadBudget } from "./result";
import { Run } from "./run";
import { Session, type SessionFacts } from "./session";
import { type Lease, Sessions } from "./sessions";
import { readSource } from "./source";
import { encodeStatement } from "./statement";
import { Transaction } from "./transaction";

export interface CubridConnection {
  readonly facts: SessionFacts;
  readonly endpoint: CubridEndpoint;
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

/** The releases this package was measured with. */
const MEASURED: ReadonlySet<string> = new Set(["11.2", "11.4"]);

/** The cautions of the connection: a certificate nobody checks, text of another encoding, and another release. */
function cautionsOf(
  { tls }: OpenContext,
  { charset }: CubridEndpoint,
  facts: SessionFacts,
): NonNullable<OpenAnswer<CubridConnection>["cautions"]> {
  const [release, major, minor] = /^(\d{1,4})\.(\d{1,4})(?=\.|$)/.exec(facts.version) ?? [];
  const isOther = charset.name === "utf-8" && (facts.charset === "iso88591" || facts.charset === "euckr");
  return [
    ...(tls?.mode === "require" ? [{ id: "unverified-tls" }] : []),
    ...(isOther ? [{ id: `text-${facts.charset}` }] : []),
    ...(release === undefined || MEASURED.has(release)
      ? []
      : [{ id: "unmeasured-release", values: { major: Number(major), minor: Number(minor) } }]),
  ];
}

async function open(ctx: OpenContext): Promise<OpenAnswer<CubridConnection>> {
  try {
    const endpoint = readConnectionOptions(ctx);
    const { signal, socketEgress } = ctx;
    const readOnly = readOnlySentence(ctx);
    const session = await Session.open(endpoint, socketEgress, signal);
    const { facts } = session;
    const sessions = new Sessions(endpoint, socketEgress, session, readOnly !== undefined);
    const cautions = cautionsOf(ctx, endpoint, facts);
    return {
      handle: {
        facts,
        endpoint,
        sessions,
        transaction: new Transaction(sessions),
        runs: new Set(),
        named: new Map(),
        readOnly,
      },
      serverVersion: facts.version,
      engineUser: facts.user,
      ...(cautions.length > 0 ? { cautions } : {}),
    };
  } catch (error) {
    throw toThrown(error);
  }
}

async function close({ runs, sessions, transaction }: CubridConnection): Promise<void> {
  await Promise.all(Array.from(runs, (run) => run.cancel()));
  transaction.leave();
  await sessions.close();
}

async function execute(
  connection: CubridConnection,
  request: ExecuteRequest,
  ctx: CallContext,
): Promise<ExecuteAnswer> {
  const { endpoint, sessions, transaction, readOnly } = connection;
  const { statement, scope } = request;
  try {
    const text = encodeStatement(statement, endpoint.charset);
    if (readOnly !== undefined) {
      const refusal = refuseWrite(statement);
      if (refusal !== undefined) throw refusedBeforeSend(`${refusal} ${readOnly}`);
    }
    if (request.plan === true) return await explain(sessions, { statement, text }, ctx);
    if (request.transaction !== true) {
      return await run(connection, request, text, ctx, (signal) => sessions.forStatement(scope, signal));
    }
    const answer = await run(connection, request, text, ctx, () => Promise.resolve(transaction.borrow()));
    return { ...answer, sessionState: transaction.state };
  } catch (error) {
    throw toThrown(error);
  }
}

async function run(
  { runs, named }: CubridConnection,
  { statement, page, scope, runId }: ExecuteRequest,
  text: Buffer,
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
  return started.execute({ statement, text, page }, lend);
}

async function transact(
  { transaction }: CubridConnection,
  request: TransactionRequest,
  { signal }: CallContext,
): Promise<TransactionAnswer> {
  try {
    return await transaction.run(request, signal);
  } catch (error) {
    throw toThrown(error);
  }
}

const aboutOf = ({ facts, endpoint }: CubridConnection): About => ({
  version: facts.version,
  database: endpoint.database,
});

/** Runs a read of the catalog on its connection. */
async function catalog<T>(
  { sessions, facts }: CubridConnection,
  { signal: caller }: CallContext,
  read: (catalog: Catalog) => Promise<T>,
): Promise<T> {
  try {
    return await sessions.catalog(caller, (session, signal) =>
      read({ session, signal, user: facts.user, budget: new ReadBudget() }),
    );
  } catch (error) {
    throw toThrown(error);
  }
}

export function cubridProviderImpl(): ProviderImpl<CubridConnection> {
  return {
    open,
    close,
    health: (connection, ctx) => catalog(connection, ctx, (on) => readHealth(on, aboutOf(connection))),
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
        catalog(connection, ctx, (on) => readPanel(on, aboutOf(connection), request)),
    },
  };
}
