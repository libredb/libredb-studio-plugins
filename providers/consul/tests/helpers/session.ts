/** An open connection of the served record to an in-process agent, and its editor and Keys panel. */
import { afterEach } from "bun:test";
import type { ExecuteAnswer, KeyScanRequest, PageBound } from "@libredb/provider-sdk/calls";
import type { Total } from "../../src/answer-total";
import { type ConsulServer, consulServer } from "./consul-server";
import { callContext, openContext, type Opening, rowsOf, served } from "./served";

export interface ReadResult {
  readonly rows: readonly Record<string, unknown>[];
  readonly notices: readonly string[];
  /** What the result is told with as it is closed. */
  readonly end: { readonly rowCount?: number; readonly boundApplied?: boolean };
  readonly answer: ExecuteAnswer;
}

type Provider = ReturnType<typeof served>;

export interface TestSession {
  readonly server: ConsulServer;
  readonly provider: Provider;
  readonly handle: Awaited<ReturnType<Provider["open"]>>["handle"];
  readonly serverVersion: string | undefined;
  /** Runs `statement` as the editor does, and reads the rows of its page. */
  run(statement: string, page?: PageBound, runId?: string, signal?: AbortSignal): Promise<ReadResult>;
  scan(
    request?: Partial<Omit<KeyScanRequest, "level">>,
  ): Promise<Awaited<ReturnType<NonNullable<NonNullable<Provider["objects"]>["keyScan"]>>>>;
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

export interface Fixture extends Opening {
  /** Fills the store before the open. */
  readonly keys?: Readonly<Record<string, string | Buffer>>;
  readonly take?: ConsulServer["take"];
  readonly total?: Total;
}

/** Reads the one result of `answer` to its end, and closes it. */
async function readAll(answer: ExecuteAnswer): Promise<ReadResult> {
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

export async function session({ keys = {}, take, total, ...opening }: Fixture = {}): Promise<TestSession> {
  const server = await consulServer();
  ended.push(() => server.close());
  for (const [key, value] of Object.entries(keys)) server.seed(key, value);
  const provider = served(total);
  const { handle, serverVersion } = await provider.open(openContext(server.port, opening));
  let isOpen = true;
  const close = async (): Promise<void> => {
    if (!isOpen) return;
    isOpen = false;
    await provider.close(handle, callContext());
  };
  ended.push(close);
  server.take = take;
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
    async run(statement, page = { limit: 500, offset: 0 }, runId, signal) {
      const answer = await provider.console?.execute?.(
        handle,
        { statement, page, ...(runId === undefined ? {} : { runId }) },
        callContext(signal === undefined ? {} : { signal }),
      );
      if (answer === undefined) throw new Error("execute is not served");
      return readAll(answer);
    },
    async scan(request = {}) {
      const scan = provider.objects?.keyScan;
      if (scan === undefined) throw new Error("keyScan is not served");
      return scan(handle, { cursor: "0", count: 200, level: true, ...request }, callContext());
    },
  };
}
