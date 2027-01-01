/** A client of the package on a scripted server, below the record, and what a call of it came to. */
import { afterEach } from "bun:test";
import type { SocketEgress, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type CallTime, type Client, createClient, type Reader } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { passThroughEgress } from "./egress";
import { ldapServer, type Script, type ScriptedServer } from "./ldap-server";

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
  const server = await ldapServer(script);
  after(() => server.close());
  return server;
}

export const USER = "uid=reader,ou=people,dc=example,dc=test";
export const PASSWORD = "a-word-of-a-test";
export const SIGN_IN = { user: USER, password: PASSWORD };
/** A connection that sends no password needs no TLS. */
export const ANONYMOUS = { signIn: "anonymous" };

export interface LineOptions {
  readonly connection?: Readonly<Record<string, unknown>>;
  readonly tls?: Readonly<Record<string, unknown>>;
  readonly egress?: SocketEgress;
  readonly tunnelFarEnd?: TunnelFarEnd;
  readonly connectionId?: string;
}

export function optionsOf(port: number, { connection = ANONYMOUS, tls, tunnelFarEnd, connectionId }: LineOptions = {}) {
  return readConnectionOptions({
    connection: { host: "127.0.0.1", port, ...connection } as never,
    ...(tls === undefined ? {} : { tls: tls as never }),
    ...(tunnelFarEnd === undefined ? {} : { tunnelFarEnd }),
    ...(connectionId === undefined ? {} : { connectionId }),
  });
}

export function clientOf(port: number, options: LineOptions = {}): Client {
  const client = createClient(optionsOf(port, options), options.egress ?? passThroughEgress());
  after(async () => client.close());
  return client;
}

export interface TimeOptions {
  readonly signal?: AbortSignal;
  readonly forMs?: number;
}

export const timeOf = ({ signal, forMs = 10_000 }: TimeOptions = {}): CallTime => ({
  signal: signal ?? new AbortController().signal,
  until: Date.now() + forMs,
  late: "The time of the test is over.",
});

/** A reader on a server of its own. */
export async function readerOn(
  script: Script,
  options: LineOptions & TimeOptions = {},
): Promise<{ readonly server: ScriptedServer; readonly client: Client; readonly reader: Reader }> {
  const server = await scripted(script);
  const client = clientOf(server.port, options);
  return { server, client, reader: client.reader(timeOf(options)) };
}

/** What `work` was refused with, as its kind and its words. */
export async function failure(work: Promise<unknown> | (() => unknown)): Promise<{ kind: unknown; message: string }> {
  try {
    const answer = await (typeof work === "function" ? work() : work);
    return { kind: "none", message: `answered ${JSON.stringify(answer)}` };
  } catch (error) {
    return { kind: (error as { kind?: unknown }).kind, message: (error as Error).message };
  }
}
