/**
 * An in-process HTTP server in the place of a broker's web server with the bridge behind it. Every body it is sent is
 * read by a reader of its own (request-reader.ts), and one that is no row of the table there fails the test that sent
 * it as the bridge is closed. It answers each request what a test hands it by the request's name in the table, or what
 * a real broker answered to the same one.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer, type ServerOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { BASIC } from "./credentials";
import { readBody, type ReadRequest } from "./request-reader";

/** The bridge's answer to one request, `status` inside it. */
export type Reply = Readonly<Record<string, unknown>>;
export type Replies = Readonly<Record<string, Reply | ((read: ReadRequest) => Reply)>>;

/** An answer of the web server itself, in the place of the bridge's. */
export interface Page {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

export const ok = (value: unknown): Reply => ({ status: 200, value });

/** A refusal inside an answer of 200, as the bridge writes one. */
export const refused = (status: number, type: string, error: string): Reply => ({ status, error_type: type, error });
/** The broker has no MBean of the name. */
export const missing = refused(
  404,
  "javax.management.InstanceNotFoundException",
  "javax.management.InstanceNotFoundException : No MBean with pattern x found for READ request",
);
export const notAuthorized = refused(
  403,
  "java.lang.Exception",
  "java.lang.Exception : User not authorized to access operation: listQueues(java.lang.String,int,int)",
);

/** A page as a web server writes one. */
export const html = (status: number): Page => ({
  status,
  headers: { "content-type": "text/html;charset=iso-8859-1" },
  body: `<html>\n<head><title>Error ${status}</title></head>\n<body><h2>HTTP ERROR ${status}</h2></body>\n</html>\n`,
});

/** The opening of each product. */
export const OPENED = {
  artemis: ok({
    'org.apache.activemq.artemis:broker="0.0.0.0"': { Name: "0.0.0.0", Version: "2.58.0", Active: true },
  }),
  activemq: ok({
    "org.apache.activemq:brokerName=localhost,type=Broker": { BrokerName: "localhost", BrokerVersion: "6.4.1" },
  }),
} as const;

/** A list of Artemis, which is a text of JSON of its own. */
export const list = (data: readonly unknown[], count: number = data.length): Reply =>
  ok(JSON.stringify({ data, count }));
/** The MBeans of a reading of ActiveMQ Classic, whose names the package does not read. */
export const beans = (entries: readonly unknown[]): Reply =>
  ok(Object.fromEntries(entries.map((entry, at) => [`org.apache.activemq:bean=${at}`, entry])));

export interface Recorded {
  readonly url: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly text: string;
  readonly reads: readonly ReadRequest[];
}

/** Answers a whole request in the bridge's place, or takes the response over, to stall or break it. */
export type Handler = (recorded: Recorded, response: ServerResponse) => Page | undefined;

export interface FakeBridgeOptions {
  readonly replies?: Replies;
  /** What a real broker answered, by the request's own text. */
  readonly captured?: ReadonlyMap<string, Reply>;
  readonly page?: Page | Handler;
  readonly tls?: ServerOptions;
  /** Whether a request without the fixture's user and password is refused, as ActiveMQ Classic refuses one. */
  readonly signIn?: boolean;
}

export interface FakeBridge {
  readonly port: number;
  readonly requests: readonly Recorded[];
  /** What is answered from now on; a test may change it between requests. */
  replies: Replies;
  page: Page | Handler | undefined;
  /** The sockets clients have opened so far, and those of them that are still open. */
  readonly sockets: { dialled: number; open: number };
  /** The requests so far by their names, those of one body together. */
  asked(): string[];
  /** Fails where a request arrived that is no row of the table. */
  close(): Promise<void>;
}

/** More bodies than any test sends. A client that goes on beyond them is refused, so its test ends. */
const MOST_REQUESTS = 2_000;
/**
 * How long the server keeps an idle connection. A server of the runtime keeps one for 5 seconds from the moment it
 * wrote its answer. A client short of CPU reads that answer seconds later, so the server would close the connection as
 * the next request arrives on it, which a real one, with its half a minute and more, does not do.
 */
const IDLE_CONNECTION_MS = 120_000;
const JSON_TYPE = { "content-type": "application/json" };

export async function fakeBridge(options: FakeBridgeOptions = {}): Promise<FakeBridge> {
  const { captured, tls, signIn = false } = options;
  const requests: Recorded[] = [];
  const strangers: string[] = [];
  const sockets = { dialled: 0, open: 0 };

  const replyOf = (read: ReadRequest): Reply => {
    const given = bridge.replies[read.id];
    if (given !== undefined) return typeof given === "function" ? given(read) : given;
    return captured?.get(JSON.stringify(read.body)) ?? missing;
  };

  const answer = (incoming: IncomingMessage, response: ServerResponse, text: string): void => {
    let reads: readonly ReadRequest[] = [];
    try {
      if (incoming.method !== "POST") throw new Error(`the method ${incoming.method}`);
      reads = readBody(text);
    } catch (error) {
      strangers.push((error as Error).message);
      response.writeHead(500).end();
      return;
    }
    const recorded = { url: incoming.url ?? "", headers: incoming.headers as Recorded["headers"], text, reads };
    requests.push(recorded);
    const isSignedIn = !signIn || incoming.headers.authorization === `Basic ${BASIC}`;
    const { page } = bridge;
    const own =
      requests.length > MOST_REQUESTS
        ? html(500)
        : !isSignedIn
          ? html(401)
          : typeof page === "function"
            ? undefined
            : page;
    const taken = own ?? (typeof page === "function" ? page(recorded, response) : undefined);
    if (taken === undefined && typeof page === "function" && isSignedIn && requests.length <= MOST_REQUESTS) return;
    const replies = taken === undefined ? reads.map(replyOf) : [];
    const {
      status = 200,
      headers = JSON_TYPE,
      body = "",
    } = taken ?? {
      body: JSON.stringify(text.startsWith("[") ? replies : replies[0]),
    };
    response.writeHead(status, headers);
    response.end(body);
  };
  const listener = (incoming: IncomingMessage, response: ServerResponse): void => {
    const parts: Buffer[] = [];
    incoming.on("data", (part: Buffer) => parts.push(part));
    incoming.on("end", () => answer(incoming, response, Buffer.concat(parts).toString("utf8")));
  };
  const server: Server = tls === undefined ? createServer(listener) : createTlsServer(tls, listener);
  server.keepAliveTimeout = IDLE_CONNECTION_MS;
  server.on("connection", (socket) => {
    sockets.dialled += 1;
    sockets.open += 1;
    socket.once("close", () => {
      sockets.open -= 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const bridge: FakeBridge = {
    port: (server.address() as AddressInfo).port,
    requests,
    replies: options.replies ?? {},
    page: options.page,
    sockets,
    asked: () => requests.map(({ reads }) => reads.map(({ id }) => id).join("+")),
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      if (strangers.length > 0) throw new Error(`requests of no row of the table:\n${strangers.join("\n")}`);
    },
  };
  return bridge;
}
