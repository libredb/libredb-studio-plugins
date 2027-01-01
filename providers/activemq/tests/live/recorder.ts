/**
 * Stands between the package and the broker of the live check and reads every request with a reader of its own
 * (request-reader.ts): one that is no row of the table there fails the run. It hands on what it was sent, to one of
 * the addresses it knows, and keeps each request with the reply it got.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { parseExact } from "@libredb/provider-sdk/values";
import { readBody, type ReadRequest } from "../helpers/request-reader";
import type { Broker } from "./stack";

const ADDRESSES: ReadonlySet<string> = new Set(["/console/jolokia/", "/api/jolokia/", "/nowhere/jolokia/"]);
/** ActiveMQ Classic takes 100 requests in a second from one address. */
const GAP_MS = 12;

export interface Exchange {
  readonly read: ReadRequest;
  /** The reply as the broker wrote it, its numbers kept as their digits. */
  readonly reply: Readonly<Record<string, unknown>> | undefined;
}

export interface Recorder {
  readonly port: number;
  /** Every request that arrived, as it was sent, and why one is none of the table. */
  readonly sent: readonly string[];
  readonly strangers: readonly string[];
  readonly exchanges: readonly Exchange[];
  close(): void;
}

const bodyOf = async (incoming: IncomingMessage): Promise<string> => {
  const parts: Buffer[] = [];
  for await (const part of incoming) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
};

export async function startRecorder(broker: Broker): Promise<Recorder> {
  const sent: string[] = [];
  const strangers: string[] = [];
  const exchanges: Exchange[] = [];
  let free: Promise<unknown> = Promise.resolve();

  async function handOn(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const text = await bodyOf(incoming);
    const address = [...ADDRESSES].find((each) => each === incoming.url);
    sent.push(`${incoming.method} ${incoming.url} ${text}`);
    let read: readonly ReadRequest[] = [];
    try {
      if (incoming.method !== "POST" || address === undefined) throw new Error("another address or method");
      read = readBody(text);
    } catch (error) {
      strangers.push(`${(error as Error).message}: ${incoming.method} ${incoming.url}`);
      response.writeHead(500).end();
      return;
    }
    const before = free;
    free = before.then(() => new Promise((resolve) => setTimeout(resolve, GAP_MS)));
    await before;
    const headers = Object.fromEntries(
      ["authorization", "origin", "content-type", "accept"].map((name) => [name, String(incoming.headers[name] ?? "")]),
    );
    const answer = await fetch(`http://127.0.0.1:${broker.port}${address}`, {
      method: "POST",
      headers,
      body: text,
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    });
    const body = await answer.text();
    if (answer.status === 200 && body.trimStart().startsWith("<") === false) {
      const parsed = parseExact(body) as Exchange["reply"] | Exchange["reply"][];
      const replies = Array.isArray(parsed) ? parsed : [parsed];
      exchanges.push(...read.map((each, at) => ({ read: each, reply: replies[at] })));
    }
    const kept = ["content-type", "retry-after", "location"].flatMap((name) => {
      const value = answer.headers.get(name);
      return value === null ? [] : [[name, value] as const];
    });
    response.writeHead(answer.status, Object.fromEntries(kept));
    response.end(body);
  }

  const server = createServer((incoming, response) => {
    void handOn(incoming, response).catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    sent,
    strangers,
    exchanges,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
