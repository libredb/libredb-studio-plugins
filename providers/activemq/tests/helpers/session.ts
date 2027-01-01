/** An open connection of the served record to a fake bridge, and the calls Studio makes on it. */
import { afterEach } from "bun:test";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import type { EngineId } from "../../src/product";
import { type FakeBridge, fakeBridge, type FakeBridgeOptions, OPENED } from "./fake-bridge";
import { callContext, type CallOptions, type Opening, openContext, rowsOf, served, warningsOf } from "./served";

const cleanups: (() => unknown)[] = [];
/** Runs `cleanup` at the end of the test, before those that were given earlier. */
export const atEnd = (cleanup: () => unknown): void => void cleanups.push(cleanup);
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- a session is closed before its bridge, in the order they were made.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A bridge that is closed at the end of the test, which fails there where it was asked for what is no row. */
export async function bridge(options: FakeBridgeOptions = {}): Promise<FakeBridge> {
  const made = await fakeBridge(options);
  atEnd(() => made.close());
  return made;
}

const atTop = (request: object): object =>
  "path" in request || ("action" in request && request.action === "containers")
    ? request
    : { container: [], ...request };

/** An open connection to a bridge of `options`, whose opening is answered where nothing else is said. */
export async function session(engine: EngineId, options: FakeBridgeOptions = {}, opening: Opening = {}) {
  const server = await bridge({ ...options, replies: { open: OPENED[engine], ...options.replies } });
  const record = served();
  const { handle, serverVersion } = await record.open(openContext(server.port, { engine, ...opening }));
  (server.requests as unknown[]).length = 0;
  let isOpen = true;
  const close = async () => {
    if (isOpen) await record.close(handle, callContext());
    isOpen = false;
  };
  atEnd(close);
  const execute = (statement: string, rest: Partial<ExecuteRequest> = {}, call: CallOptions = {}) =>
    record.console.execute(handle, { statement, page: { limit: 501, offset: 0 }, ...rest }, callContext(call));
  return {
    server,
    record,
    handle,
    serverVersion,
    close,
    execute,
    /** The rows of a command and the sentences beside them. */
    async run(statement: string) {
      const answer = await execute(statement);
      return { rows: await rowsOf(answer), warnings: warningsOf(answer) };
    },
    /** A call of the tree, in the one place there is: no product has a level above its objects. */
    tree: async (request: object): Promise<unknown> =>
      record.objects?.tree?.(handle, atTop(request) as never, callContext()),
    /** The document of an object, read from its text. */
    async source(kind: string, name: string): Promise<unknown> {
      const document = await record.objects?.source?.(handle, { kind, path: [name] } as never, callContext());
      const [part] = document?.parts ?? [];
      return part !== undefined && "text" in part ? JSON.parse(part.text) : undefined;
    },
    async overview() {
      const answer = await record.monitoring?.panel?.(handle, { panel: "overview" } as never, callContext());
      if (answer === undefined || !("overview" in answer)) throw new Error("no overview");
      return answer.overview;
    },
    check: async () => record.testConnection?.check?.(handle, callContext()),
  };
}
