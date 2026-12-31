/** The record over a server in IoTDB's place, as the tests of both engines call it. */
import { afterEach } from "bun:test";
import type { MonitoringPanelRequest, TreeRequest } from "@libredb/provider-sdk/calls";
import { type FakeIotdb, type FakeOptions, type FakeSession, fakeIotdb } from "./fake-iotdb";
import { type CallOptions, callContext, type Opening, openContext, served } from "./served";

export const provider = served();
const servers: FakeIotdb[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

export const until = async (holds: () => boolean): Promise<void> => {
  // oxlint-disable-next-line no-await-in-loop -- looked at again until it is so.
  while (!holds()) await Bun.sleep(1);
};

async function started(options: FakeOptions = {}): Promise<FakeIotdb> {
  const server = await fakeIotdb(options);
  servers.push(server);
  return server;
}

export interface Asking extends CallOptions {
  readonly limit?: number;
  readonly offset?: number;
  readonly unlimited?: true;
  readonly plan?: true;
  readonly runId?: string;
}

/** The database `session` was opened in. */
export const databaseOf = ({ signIn }: FakeSession): string | undefined =>
  (signIn[5] as ReadonlyMap<string, Buffer>).get("db")?.toString();

/** An open connection. The open is answered by the server itself, but for its databases. */
export async function opened(options: FakeOptions = {}, opening: Opening = {}) {
  let isOpen = false;
  const server = await started({
    ...options,
    answer: (sql, session) => (isOpen || sql === "SHOW DATABASES" ? options.answer?.(sql, session) : undefined),
  });
  const { handle } = await provider.open(openContext(server.port, opening));
  isOpen = true;
  const before = server.sessions.length;
  return {
    server,
    handle,
    /** The statements since the open, in the order they came. */
    asked: () => server.sessions.slice(before).flatMap(({ statements }) => statements),
    execute(statement: string, { limit = 501, offset = 0, unlimited, plan, runId, ...call }: Asking = {}) {
      return provider.console!.execute(
        handle,
        {
          statement,
          page: unlimited === true ? { unlimited } : { limit, offset },
          ...(plan === undefined ? {} : { plan }),
          ...(runId === undefined ? {} : { runId }),
        },
        callContext(call),
      );
    },
    cancel: (runId: string) => provider.console!.cancel!(handle, { runId }, callContext()),
    tree: (request: TreeRequest) => provider.objects!.tree!(handle, request, callContext()),
    source: (path: readonly string[], kind: string) => provider.objects!.source!(handle, { path, kind }, callContext()),
    panel: (request: MonitoringPanelRequest, call: CallOptions = {}) =>
      provider.monitoring!.panel!(handle, request, callContext(call)),
  };
}
