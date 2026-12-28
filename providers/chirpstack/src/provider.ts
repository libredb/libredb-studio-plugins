/**
 * ChirpStack's provider implementation: read-only browsing of a LoRaWAN network server over its v4 gRPC API.
 *
 * Composition only. The tree is `objects.ts`, a source `source.ts`, a console request `request.ts` and `read.ts`, the
 * overview `monitoring.ts`, and every sentence of a failure `errors.ts`. What stays here is the session, the one failure
 * path every call takes, and the runs `console.cancel` reaches.
 *
 * The driver loads at an open: `import("./wire")` below is the one door to the gRPC client, grpc-js, protobufjs and the
 * descriptor, so importing the package loads none of them.
 */
import type {
  CallContext,
  ExecuteAnswer,
  ExecuteRequest,
  OpenAnswer,
  OpenContext,
  ProviderImpl,
  TreeAnswer,
  TreeRequest,
} from "@libredb/provider-sdk/calls";
import { rowsSource } from "@libredb/provider-sdk/calls";
import { cautionsOf } from "./cautions";
import type { ConnectionOptions } from "./connection-options";
import { ChirpstackFailure, type FailureFacts, grpcFailure, toThrown } from "./errors";
import type { ChirpstackClient } from "./grpc-client";
import { readHealth, readOverview } from "./monitoring";
import { countObjects, listContainers, listObjects } from "./objects";
import { runRead } from "./read";
import { type Reads, readsOf } from "./reads";
import { readRequest } from "./request";
import { readSource } from "./source";

const UNAUTHENTICATED = 16;

/** What one open holds. */
interface Session {
  readonly client: ChirpstackClient;
  readonly facts: FailureFacts;
  /**
   * The tenant the connection names. The tree and a request's `tenant` stay in it; an admin key's `tenants` read, and
   * a request that names an application, a device or a gateway, reach whatever the key does.
   */
  readonly tenant: string | undefined;
  /** Whether the server lets the key list tenants. */
  readonly admin: boolean;
  /** Aborted by `close`: it ends every call in flight. */
  readonly lifetime: AbortController;
  /** The console runs in flight, by run id. */
  readonly runs: Map<string, AbortController>;
}

/**
 * Whether the key lists tenants, which only an admin key and a login may: ChirpStack answers any other code 16. Every
 * other failure is the open's own.
 */
async function listsTenants(reads: Reads): Promise<boolean> {
  try {
    await reads.call("TenantService.List", { limit: 0 });
    return true;
  } catch (error) {
    if ((error as { readonly code?: unknown }).code === UNAUTHENTICATED) return false;
    throw error;
  }
}

/** Asks the server what the key reaches: the tenant the connection names, and whether it lists every one. */
async function reachOf(reads: Reads, { tenant }: ConnectionOptions): Promise<boolean> {
  if (tenant !== undefined) await reads.call("TenantService.Get", { id: tenant });
  const admin = await listsTenants(reads);
  if (!admin && tenant === undefined)
    throw new ChirpstackFailure(
      "authentication",
      "ChirpStack refused this API key for the whole server. A tenant's key also needs its Tenant ID.",
    );
  return admin;
}

async function open(ctx: OpenContext): Promise<OpenAnswer<Session>> {
  try {
    const { openClient, readConnection } = await import("./wire");
    const options = readConnection(ctx);
    const client = openClient(options);
    try {
      const admin = await reachOf(readsOf(client, ctx, options.facts.secretForms), options);
      const { facts, tenant } = options;
      const handle = { client, facts, tenant, admin, lifetime: new AbortController(), runs: new Map() };
      return { handle, cautions: cautionsOf(options.apiKey, admin) };
    } catch (error) {
      client.close();
      throw grpcFailure(error, options.facts, "open");
    }
  } catch (error) {
    throw toThrown(error);
  }
}

/** Runs `work` over the session's reads, ended by the call, the session's close or `stop`, its failure in our words. */
async function reading<Answer>(
  session: Session,
  ctx: CallContext,
  work: (reads: Reads, signal: AbortSignal) => Promise<Answer>,
  stop: readonly AbortSignal[] = [],
): Promise<Answer> {
  const signal = AbortSignal.any([ctx.signal, session.lifetime.signal, ...stop]);
  try {
    return await work(readsOf(session.client, { deadline: ctx.deadline, signal }, session.facts.secretForms), signal);
  } catch (error) {
    throw toThrown(grpcFailure(error, session.facts, "read"));
  }
}

/** Refuses a path of another tenant than the connection's: the tree never showed it. */
function requireOwnTenant(session: Session, path: readonly string[] | undefined): void {
  if (session.tenant !== undefined && path !== undefined && path[0] !== session.tenant)
    throw new ChirpstackFailure("query", "This path is not in the tenant the connection's Tenant ID names.");
}

function tree(session: Session, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  return reading(session, ctx, async (reads) => {
    switch (request.action) {
      case "containers":
        requireOwnTenant(session, request.parent);
        return { containers: await listContainers(reads, session.tenant, request.parent) };
      case "count":
        requireOwnTenant(session, request.container);
        return { counts: await countObjects(reads, request.container) };
      case "list":
        requireOwnTenant(session, request.container);
        return { objects: await listObjects(reads, request.container, request.kind) };
      // No kind has columns, so there is nothing to ask the server.
      case "describe":
        return { detail: { path: request.path, columns: [], indexes: [], foreignKeys: [] } };
      case "describeMany":
        return { details: [] };
    }
  });
}

/** One console run: the request read, then run under its id, which `console.cancel` ends it by. */
async function execute(session: Session, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  const { statement, runId } = request;
  const { runs } = session;
  const run = new AbortController();
  const started = Date.now();
  return reading(
    session,
    ctx,
    async (reads, signal) => {
      const { admin, tenant } = session;
      const read = readRequest(statement, { admin, now: started, ...(tenant === undefined ? {} : { tenant }) });
      if (runId !== undefined) {
        if (runs.has(runId))
          throw new ChirpstackFailure("refused-before-send", "A read with this run id is still running.");
        runs.set(runId, run);
      }
      try {
        const answer = await runRead(reads, read, { admin, deadline: ctx.deadline, signal });
        return {
          results: [
            rowsSource(
              answer.columns.map((name) => ({ name })),
              answer.rows,
              answer.rows.length,
            ),
          ],
          warnings: answer.warnings.map((message) => ({ message })),
          executionTimeMs: Date.now() - started,
          pageApplied: false,
        };
      } finally {
        if (runId !== undefined) runs.delete(runId);
      }
    },
    [run.signal],
  );
}

function cancel(session: Session, runId: string): boolean {
  const run = session.runs.get(runId);
  run?.abort();
  return run !== undefined;
}

export function chirpstackProviderImpl(): ProviderImpl<Session> {
  return {
    open,
    async close(session) {
      session.lifetime.abort();
      session.client.close();
    },
    health: (session, ctx) => reading(session, ctx, (reads) => readHealth(reads, session.tenant)),
    console: {
      execute,
      cancel: async (session, { runId }) => ({ cancelled: cancel(session, runId) }),
    },
    objects: {
      tree,
      source: (session, { path, kind }, ctx) =>
        reading(session, ctx, (reads) => {
          requireOwnTenant(session, path);
          return readSource(reads, path, kind);
        }),
    },
    monitoring: {
      panel: (session, _request, ctx) =>
        reading(session, ctx, async (reads) => ({ overview: await readOverview(reads, session.tenant) })),
    },
  };
}
