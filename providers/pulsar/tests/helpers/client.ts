/** A client of its own over a fake server, and the readers of one. */
import { afterEach } from "bun:test";
import { type Client, createClient, type Reader } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { PulsarError } from "../../src/errors";
import { SIGN_IN } from "./credentials";
import { passThroughEgress } from "./egress";
import { type FakeOptions, type FakePulsar, fakePulsar } from "./pulsar-server";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- a client is closed before its server is.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Has `cleanup` run behind the test. */
export const after = (cleanup: () => unknown): void => void cleanups.push(cleanup);

export interface Connected {
  readonly client: Client;
  readonly server: FakePulsar;
  reader(signal?: AbortSignal, timeLeft?: () => number): Reader;
}

export async function connected(
  options: FakeOptions = {},
  connection: Readonly<Record<string, string>> = SIGN_IN,
): Promise<Connected> {
  const server = await fakePulsar(options);
  after(() => server.close());
  const fields = { host: "127.0.0.1", port: server.port, ...connection };
  const client = createClient(readConnectionOptions({ connection: fields }), passThroughEgress());
  after(() => client.close());
  return {
    client,
    server,
    reader: (signal = new AbortController().signal, timeLeft = () => 10_000) => client.reader(signal, timeLeft),
  };
}

/** The package's failure `work` ends with. */
export async function failureOf(work: Promise<unknown>): Promise<PulsarError> {
  const error = await work.then(
    (value) => new Error(`expected a failure, got ${JSON.stringify(value)}`),
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof PulsarError)) throw error;
  return error;
}
