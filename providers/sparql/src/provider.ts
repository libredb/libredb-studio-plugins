/**
 * The provider record: the graphs and classes of the tree, the editor's queries and the health of an endpoint. This
 * module holds the session, each call's time and the one way a failure leaves; what a call asks for is in the module of
 * its name.
 *
 * A session is one open: its client, whose sockets all dial through the open's egress service, the runs that are out
 * and the classes a count has read. A close ends the client, which stops the requests that are out and those that wait
 * for a socket. An open asks the server once, so a wrong sign-in or a wrong path is no connection.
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
import { createClient, type QueryAnswer } from "./client";
import { readConnectionOptions } from "./connection-options";
import { requireEgress } from "./egress";
import { SparqlError, toThrown } from "./errors";
import { runStatement, type RunSession } from "./execute";
import { readQuery } from "./gate";
import { answerOfAsk, rowsOfText } from "./json-rows";
import { type Ask, ClassLists, describeClass, describeClasses, listGraphs } from "./objects";
import { createRuns } from "./runs";
import { createStop } from "./stop";

/** The most a query of the package's own takes, whatever its call allows. */
const OWN_QUERY_MS = 10_000;
const WRITE_IT_YOURSELF = "Write the query yourself to give it more time.";

export interface SparqlSession extends RunSession {
  readonly classes: ClassLists;
}

/** Sends one query of the package's own, and answers what `read` makes of its text. */
async function askFor<T>(
  { client, readOnly, statementTimeoutMs = OWN_QUERY_MS }: SparqlSession,
  ctx: CallContext,
  text: string,
  read: (text: string, answer: QueryAnswer) => T,
): Promise<T> {
  const query = readQuery(text, readOnly);
  const stop = createStop(ctx, Math.min(OWN_QUERY_MS, statementTimeoutMs));
  try {
    const answer = await client.send(query, stop);
    return read(await answer.rest(), answer);
  } finally {
    stop.over();
  }
}

/** Does the work of a call, whose failures leave as the SDK's. */
async function call<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toThrown(error);
  }
}

/** Whether the address answers a query under this sign-in, which costs a server nothing. */
const answers = (session: SparqlSession, ctx: CallContext): Promise<boolean> =>
  askFor(session, ctx, "ASK { }", answerOfAsk);

function open(ctx: OpenContext): Promise<OpenAnswer<SparqlSession>> {
  return call(async () => {
    const egress = requireEgress(ctx.socketEgress);
    const options = readConnectionOptions(ctx);
    const handle = {
      client: createClient(options, egress),
      runs: createRuns(),
      classes: new ClassLists(),
      readOnly: ctx.policy.refuseWrites || ctx.policy.readOnly,
      secretForms: options.secretForms,
      statementTimeoutMs: ctx.statementTimeoutMs,
    };
    try {
      await answers(handle, ctx);
    } catch (error) {
      handle.client.close();
      throw error;
    }
    return { handle };
  });
}

async function execute(session: SparqlSession, request: ExecuteRequest, ctx: CallContext): Promise<ExecuteAnswer> {
  const started = performance.now();
  return call(async () => {
    const answer = await runStatement(session, request, ctx);
    return { ...answer, executionTimeMs: Math.round(performance.now() - started) };
  });
}

/** How the tree asks: a query that is out of time is told how to get more. */
function treeAsk(session: SparqlSession, ctx: CallContext): Ask {
  return async (text) => {
    try {
      return await askFor(session, ctx, text, (answered, { isPartial, mostRows }) => ({
        rows: rowsOfText(answered),
        isPartial: isPartial || mostRows !== undefined,
      }));
    } catch (error) {
      if (
        !(error instanceof SparqlError) ||
        error.kind !== "timeout" ||
        !error.message.startsWith("The server did not")
      ) {
        throw error;
      }
      throw new SparqlError("timeout", `${error.message} ${WRITE_IT_YOURSELF}`);
    }
  };
}

function tree(session: SparqlSession, request: TreeRequest, ctx: CallContext): Promise<TreeAnswer> {
  const ask = treeAsk(session, ctx);
  return call<TreeAnswer>(async () => {
    switch (request.action) {
      case "containers":
        return { containers: request.parent === undefined ? await listGraphs(ask) : [] };
      case "count":
        return { counts: await session.classes.count(ask, request.container) };
      case "list":
        return { objects: await session.classes.list(ask, request.container) };
      case "describe":
        return { detail: await describeClass(ask, request.path) };
      case "describeMany":
        return describeClasses(ask, request.container, request.limit);
    }
  });
}

async function health(session: SparqlSession, ctx: CallContext): Promise<HealthInfo> {
  const started = performance.now();
  await call(() => answers(session, ctx));
  return {
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: "SPARQL endpoint",
    roundTripMs: Math.round(performance.now() - started),
  };
}

export function sparqlProviderImpl(): ProviderImpl<SparqlSession> {
  return {
    open,
    async close({ client }) {
      client.close();
    },
    health,
    console: {
      execute,
      cancel: async ({ runs }, { runId }) => ({ cancelled: await runs.cancel(runId) }),
    },
    objects: { tree },
  };
}
