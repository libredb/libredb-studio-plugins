/** A client of the package on a scripted server, below the record: its requests by name, and what each came to. */
import { afterEach } from "bun:test";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { type CallBounds, type Client, createClient, type Reader } from "../../src/client";
import type { OpenTimes } from "../../src/connection";
import { readConnectionOptions } from "../../src/connection-options";
import { passThroughEgress } from "./egress";
import { type Script, type ScriptedServer, zookeeperServer } from "./zookeeper-server";

const ends: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  await Promise.all(ends.splice(0).map((end) => end()));
});

/** Waits until `holds` answers true, which the time of the test bounds. */
export async function until(holds: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- each look follows a pause.
  while (!holds()) await Bun.sleep(1);
}

/** Runs `end` after the test. */
export function after(end: () => Promise<unknown>): void {
  ends.push(end);
}

/** Closes the server after the test. */
export async function scripted(script: Script = {}): Promise<ScriptedServer> {
  const server = await zookeeperServer(script);
  after(() => server.close());
  return server;
}

export interface LineOptions {
  readonly connection?: Readonly<Record<string, unknown>>;
  readonly tls?: Readonly<Record<string, unknown>>;
  readonly readOnly?: boolean;
  readonly times?: OpenTimes;
  readonly egress?: SocketEgress;
}

export function clientOf(port: number, options: LineOptions = {}): Client {
  const { connection, tls, readOnly = false, times = {}, egress = passThroughEgress() } = options;
  const read = readConnectionOptions({
    connection: { host: "127.0.0.1", port, ...connection } as never,
    ...(tls === undefined ? {} : { tls: tls as never }),
  });
  const client = createClient(read, egress, readOnly, times);
  after(() => client.close());
  return client;
}

export function readerOf(
  client: Client,
  { signal = new AbortController().signal, timeoutMs = 5_000, bounds }: Partial<ReadOptions> = {},
): Reader {
  return client.reader(signal, () => timeoutMs, bounds);
}

export interface ReadOptions {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly bounds: CallBounds;
}

/** What `work` was refused with, as its kind and its words. */
export async function failure(work: Promise<unknown>): Promise<{ kind: unknown; message: string }> {
  try {
    const answer = await work;
    const said = JSON.stringify(answer, (_, value: unknown) => (typeof value === "bigint" ? String(value) : value));
    return { kind: "none", message: `answered ${said}` };
  } catch (error) {
    return { kind: (error as { kind?: unknown }).kind, message: (error as Error).message };
  }
}
