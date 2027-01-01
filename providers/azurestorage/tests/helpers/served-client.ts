/** A client of the package on the fake server, both closed at the end of the test that made them. */
import { afterEach } from "bun:test";
import type { ConnectionFieldValues, TlsSettings } from "@libredb/provider-sdk/calls";
import { type Client, createClient, type RequestBounds } from "../../src/client";
import { type ConnectionOptions, readConnectionOptions } from "../../src/connection-options";
import { AzureError } from "../../src/errors";
import type { RowName } from "../../src/requests";
import type { Entra } from "../../src/token";
import { KEY_FIELDS } from "./credentials";
import { loopbackEgress } from "./egress";
import { type FakeAzure, fakeAzure, type Handler } from "./fake-azure";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- the client is closed before its server, in the order they were made.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

export interface Serving {
  readonly connection?: Readonly<Record<string, unknown>>;
  readonly tls?: TlsSettings;
  readonly serverTls?: Parameters<typeof fakeAzure>[1];
  /** Changes what the fields were read as, for a sign-in only an address in Azure takes. */
  readonly options?: (read: ConnectionOptions) => ConnectionOptions;
  readonly entra?: Entra;
}

export async function clientOf(
  answers: Readonly<Partial<Record<RowName, Handler>>> = {},
  { connection, tls, serverTls, options = (read) => read, entra }: Serving = {},
): Promise<{ client: Client; server: FakeAzure }> {
  const server = await fakeAzure(answers, serverTls);
  const fields = { host: "127.0.0.1", port: server.port, ...KEY_FIELDS, ...connection } as ConnectionFieldValues;
  const client = createClient(options(readConnectionOptions({ connection: fields, tls })), loopbackEgress(), entra);
  cleanups.push(() => server.close());
  cleanups.push(() => client.close());
  return { client, server };
}

export const bounds = (timeoutMs = 5_000, signal = new AbortController().signal): RequestBounds => ({
  signal,
  timeoutMs,
});

/** The package's own failure a piece of work ended with. */
export async function refusalOfWork(work: Promise<unknown>): Promise<AzureError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof AzureError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return error;
}
