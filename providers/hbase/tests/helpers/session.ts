/** An open connection of the served record to an in-process server, and its editor. */
import { afterEach } from "bun:test";
import type { ExecuteAnswer, PageBound, TreeRequest } from "@libredb/provider-sdk/calls";
import { type HBaseServer, hbaseServer, type ServerTls } from "./hbase-server";
import { callContext, type CallOptions, openContext, type Opening, rowsOf, served } from "./served";

export interface ReadResult {
  readonly rows: readonly Record<string, unknown>[];
  readonly notices: readonly string[];
  /** What the result is told with as it is closed. */
  readonly end: { readonly rowCount?: number };
  readonly answer: ExecuteAnswer;
}

type Provider = ReturnType<typeof served>;

export interface TestSession {
  readonly server: HBaseServer;
  readonly provider: Provider;
  readonly handle: Awaited<ReturnType<Provider["open"]>>["handle"];
  readonly serverVersion: string | undefined;
  /** Runs `statement` as the editor does, and reads the rows of its page. */
  run(statement: string, page?: PageBound, runId?: string, call?: CallOptions): Promise<ReadResult>;
  // oxlint-disable-next-line typescript/no-explicit-any -- each action answers a form of its own, which the test names.
  tree(request: TreeRequest): Promise<any>;
  close(): Promise<void>;
  /** The requests since the last call of this, by their targets. */
  asked(): readonly string[];
}

const ended: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const end of ended.splice(0).reverse()) {
    // oxlint-disable-next-line no-await-in-loop -- a session is closed before its server.
    await end();
  }
});

export async function startServer(tls?: ServerTls): Promise<HBaseServer> {
  const server = await hbaseServer(tls);
  ended.push(async () => {
    await server.close();
    if (server.faults.length > 0) throw new Error(server.faults.join("\n"));
  });
  return server;
}

export interface Fixture extends Opening {
  /** Fills the tables before the open. */
  readonly seed?: (server: HBaseServer) => void;
  /** A server that is there already. */
  readonly server?: HBaseServer;
}

/** Reads the one result of `answer` to its end, and closes it. */
export async function readAll(answer: ExecuteAnswer): Promise<ReadResult> {
  const [result] = answer.results;
  if (result === undefined) throw new Error("expected one result");
  let end: Awaited<ReturnType<typeof result.close>> = {};
  const rows = await rowsOf({
    ...answer,
    results: [
      {
        ...result,
        close: async () => {
          end = await result.close();
          return end;
        },
      },
    ],
  });
  const { warnings: later = [], ...rest } = end;
  return { rows, notices: [...(answer.warnings ?? []), ...later].map(({ message }) => message), end: rest, answer };
}

export async function session({ seed, server: given, ...opening }: Fixture = {}): Promise<TestSession> {
  const server = given ?? (await startServer());
  seed?.(server);
  const provider = served();
  const { handle, serverVersion } = await provider.open(openContext(server.port, opening));
  let isOpen = true;
  const close = async (): Promise<void> => {
    if (!isOpen) return;
    isOpen = false;
    await provider.close(handle, callContext());
  };
  ended.push(close);
  let seen = server.requests.length;
  return {
    server,
    provider,
    handle,
    serverVersion,
    close,
    asked() {
      const targets = server.asked().slice(seen);
      seen += targets.length;
      return targets;
    },
    async run(statement, page = { limit: 500, offset: 0 }, runId, call) {
      const answer = await provider.console?.execute?.(
        handle,
        { statement, page, ...(runId === undefined ? {} : { runId }) },
        callContext(call),
      );
      if (answer === undefined) throw new Error("execute is not served");
      return readAll(answer);
    },
    async tree(request) {
      const tree = provider.objects?.tree;
      if (tree === undefined) throw new Error("the tree is not served");
      return tree(handle, request, callContext());
    },
  };
}
