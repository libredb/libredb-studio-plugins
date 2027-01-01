/** An open connection of the served record to an in-process catalog, and its editor. */
import { afterEach } from "bun:test";
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import type { Total } from "../../src/answer-total";
import { type Catalog, catalogServer, type World } from "./catalog-server";
import { SHOP } from "./metadata";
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
  readonly server: Catalog;
  readonly provider: Provider;
  readonly handle: Awaited<ReturnType<Provider["open"]>>["handle"];
  /** Runs `statement` as the editor does, and reads the rows of its page. */
  run(statement: string, page?: PageBound, runId?: string, signal?: AbortSignal): Promise<ReadResult>;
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
  readonly world?: World;
  /** Members of the server itself, set before the open. */
  readonly server?: Partial<Pick<Catalog, "accepts" | "config" | "pageSize" | "expiresIn" | "world">>;
  /** Takes requests over from the open on. */
  readonly taken?: Catalog["take"];
  /** Takes requests over once the connection is open. */
  readonly take?: Catalog["take"];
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

export async function session({
  world = SHOP,
  server: more = {},
  taken,
  take,
  total,
  ...opening
}: Fixture = {}): Promise<TestSession> {
  const server = Object.assign(await catalogServer(), { world, ...more, take: taken });
  ended.push(() => server.close());
  const provider = served(total);
  const { handle } = await provider.open(openContext(server.port, opening));
  let isOpen = true;
  const close = async (): Promise<void> => {
    if (!isOpen) return;
    isOpen = false;
    await provider.close(handle, callContext());
  };
  ended.push(close);
  if (take !== undefined) server.take = take;
  let seen = server.requests.length;
  return {
    server,
    provider,
    handle,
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
  };
}
