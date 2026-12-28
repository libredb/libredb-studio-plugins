/**
 * A ClickHouse stand-in on a real loopback socket, for the tests of the request that carries a statement over
 * ClickHouse's HTTP interface (src/http-transport.ts).
 *
 * The package's request dials with the SDK's text transport, which never reads `fetch`, so a replaced `fetch` (what
 * Studio's legacy suite used) cannot stand in for the server: every request here reaches a node:http listener on
 * 127.0.0.1 over a socket. Each request is answered with a `Reply` of tests/helpers/scripted-server.ts, written as the
 * server writes it: the status, the body, `X-ClickHouse-Format` and `X-ClickHouse-Summary`, and on a failure
 * `X-ClickHouse-Exception-Code`. A reply may also hold the socket open (`hang`), or send the head and part of the body
 * and then hold or cut the socket (`stall`, `cut`), or write its body a chunk at a time as the client takes it
 * (`chunks`), and every request the listener received is recorded.
 */
import { lookup as dnsLookup } from "node:dns";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, LookupFunction } from "node:net";
import type { LookupSource } from "@libredb/provider-sdk/net";
import type { Reply } from "./scripted-server";

/** A canned answer, or the socket held or cut. */
export interface HttpReply extends Reply {
  /** Headers written beside the ones `Reply` states, as written. */
  readonly headers?: Readonly<Record<string, string>>;
  /** `hang`: never answer; `stall`: the head and part of the body, then hold; `cut`: the same, then destroy. */
  readonly behaviour?: "hang" | "stall" | "cut";
  /** The body in the place of `body`: each chunk is asked for once the connection took the ones before. */
  readonly chunks?: AsyncIterable<string> | Iterable<string>;
  /** Close the connection after the chunks without ending the body, as the server does after an exception. */
  readonly cutAfterChunks?: true;
}

/** One request the listener received. */
export interface ReceivedRequest {
  readonly method: string;
  readonly path: string;
  readonly params: URLSearchParams;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** A listener on 127.0.0.1 answering each request with `replyFor`. */
export interface HttpServer {
  readonly port: number;
  readonly received: ReceivedRequest[];
  /** Replaced by a test to script another server. */
  replyFor: (request: ReceivedRequest) => HttpReply;
  /** Resolves with the request whose statement holds `match`, when the listener receives one. */
  arrival(match: string): Promise<ReceivedRequest>;
  /** Resolves once the listener received `count` more requests whose statement holds `match`. */
  arrivals(match: string, count: number): Promise<void>;
  /** Resolves with the statement of an answer whose connection the client closed before its chunks were written. */
  letGo(): Promise<string>;
  close(): Promise<void>;
}

/** The headers a `Reply` states, as the server writes them. */
function replyHeaders(reply: HttpReply): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json; charset=UTF-8" };
  const format = reply.format === undefined ? "JSONCompact" : reply.format;
  if (format !== null) headers["x-clickhouse-format"] = format;
  const summary = reply.summary === undefined ? { written_rows: "0", elapsed_ns: "1200000" } : reply.summary;
  if (summary !== null) headers["x-clickhouse-summary"] = JSON.stringify(summary);
  if (reply.exceptionCode !== undefined) headers["x-clickhouse-exception-code"] = String(reply.exceptionCode);
  return { ...headers, ...reply.headers };
}

/** Writes `chunks` to `response` as its connection takes them; false once the client closed it. */
async function writeChunks(response: ServerResponse, chunks: NonNullable<HttpReply["chunks"]>): Promise<boolean> {
  const gone = new Promise<void>((resolve) => response.once("close", resolve));
  for await (const chunk of chunks) {
    if (response.destroyed) return false;
    if (response.write(chunk)) continue;
    await Promise.race([new Promise<void>((resolve) => response.once("drain", resolve)), gone]);
  }
  return !response.destroyed;
}

/** Starts a listener answering `replyFor`, on a port the system picks. */
export async function startHttpServer(replyFor: (request: ReceivedRequest) => HttpReply): Promise<HttpServer> {
  const held = new Set<ServerResponse>();
  const lettingGo: ((statement: string) => void)[] = [];
  const waiting: { match: string; resolve: (request: ReceivedRequest) => void }[] = [];
  const listener: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const received: ReceivedRequest = {
        method: request.method ?? "",
        path: url.pathname,
        params: url.searchParams,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      server.received.push(received);
      for (const wait of waiting.filter((one) => received.body.includes(one.match))) {
        waiting.splice(waiting.indexOf(wait), 1);
        wait.resolve(received);
      }
      const reply = server.replyFor(received);
      if (reply.behaviour === "hang") {
        held.add(response);
        return;
      }
      response.writeHead(reply.status ?? 200, replyHeaders(reply));
      if (reply.chunks !== undefined) {
        void writeChunks(response, reply.chunks).then((whole) => {
          if (!whole) for (const resolve of lettingGo.splice(0)) resolve(received.body);
          else if (reply.cutAfterChunks) response.write("", () => response.socket?.end());
          else response.end();
        });
        return;
      }
      if (reply.behaviour === "stall" || reply.behaviour === "cut") {
        response.write((reply.body ?? "").slice(0, 10));
        if (reply.behaviour === "cut") response.socket?.destroy();
        else held.add(response);
        return;
      }
      response.end(reply.body ?? "");
    });
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const server: HttpServer = {
    port: (listener.address() as AddressInfo).port,
    received: [],
    replyFor,
    arrival: (match) => new Promise((resolve) => waiting.push({ match, resolve })),
    arrivals: async (match, count) => {
      // oxlint-disable-next-line no-await-in-loop -- one after the other: a request settles one wait.
      for (let index = 0; index < count; index += 1) await server.arrival(match);
    },
    letGo: () => new Promise((resolve) => lettingGo.push(resolve)),
    close: async () => {
      for (const response of held) response.socket?.destroy();
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    },
  };
  return server;
}

/** A stand-in for the egress service's lookup: the runtime's own, for a test that dials the loopback listener. */
export const LOOPBACK_LOOKUP: LookupSource = () => dnsLookup as unknown as LookupFunction;
