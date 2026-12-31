/** Connections of the served record to servers of the tests, which `closeAll` ends after each one. */
import { expect } from "bun:test";
import { type FakeExasol, fakeExasol, type FakeOptions } from "./fake-exasol";
import { callContext, type CallOptions, type Opening, openContext, served } from "./served";

export const provider = served();
const servers: FakeExasol[] = [];

export async function closeAll(): Promise<void> {
  await Promise.all(servers.splice(0).map((server) => server.close()));
}

export async function start(options: FakeOptions = {}): Promise<FakeExasol> {
  const server = await fakeExasol(options);
  servers.push(server);
  return server;
}

export const READ_ONLY: Opening = { policy: { refuseWrites: true } };

export interface Execution extends CallOptions {
  readonly limit?: number;
  readonly offset?: number;
  readonly runId?: string;
}

export async function opened(options: FakeOptions = {}, opening: Opening = {}) {
  const server = await start(options);
  const { handle } = await provider.open(openContext(server.port, opening));
  const execute = (statement: string, { limit = 501, offset = 0, runId, ...call }: Execution = {}) =>
    provider.console!.execute(
      handle,
      { statement, page: { limit, offset }, ...(runId === undefined ? {} : { runId }) },
      callContext(call),
    );
  const cancel = (runId: string) => provider.console!.cancel!(handle, { runId }, callContext());
  return { server, handle, execute, cancel };
}

/** Waits until `holds`, and fails where it does not within two seconds. */
export async function until(holds: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- looked at again until it is so.
  for (let waited = 0; !holds() && waited < 2_000; waited += 5) await Bun.sleep(5);
  expect(holds()).toBe(true);
}
