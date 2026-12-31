/** The client of a connection to a server of this machine, for what stands below the record. */
import type { SocketEgress, TlsSettings } from "@libredb/provider-sdk/calls";
import { type Client, createClient, type Send } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { HBaseError } from "../../src/errors";
import { passThroughEgress } from "./egress";

export interface Direct {
  readonly fields?: Readonly<Record<string, string | number | boolean>>;
  readonly readOnly?: boolean;
  readonly egress?: SocketEgress;
  readonly tls?: TlsSettings;
}

export function clientOf(port: number, { fields = {}, readOnly = false, egress, tls }: Direct = {}): Client {
  const connection = { host: "127.0.0.1", port, ...fields };
  const options = readConnectionOptions({ connection, ...(tls === undefined ? {} : { tls }) });
  return createClient(options, egress ?? passThroughEgress(), readOnly);
}

export const senderOf =
  (client: Client, timeoutMs = 10_000, signal = new AbortController().signal): Send =>
  (request) =>
    client.send(request, { signal, timeoutMs });

export async function failure(work: Promise<unknown>): Promise<HBaseError> {
  const error = await work.then(
    (answer) => new Error(`expected a failure, got ${JSON.stringify(answer)}`),
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof HBaseError)) throw error;
  return error;
}
