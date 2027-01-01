/**
 * An in-process HTTP server in Graylog's place. It answers what a test hands it for a route, records every request it
 * received, refuses one that is not signed in where it is told to, and answers a route it was handed nothing for as a
 * real server answers an address it does not have.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer, type ServerOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { BASIC } from "./credentials";

export interface Answer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** An object is sent as JSON, a string as it is. */
  readonly body?: unknown;
}

export interface Recorded {
  readonly method: string;
  readonly route: string;
  readonly url: string;
  /** What was sent with it, read from JSON; undefined where nothing was. */
  readonly body: Readonly<Record<string, unknown>> | undefined;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** An answer, one per request, or a handler that takes the response over, to stall or break it. */
export type Handler = Answer | ((request: Recorded, response: ServerResponse) => Answer | undefined);

export interface FakeServer {
  readonly port: number;
  readonly requests: Recorded[];
  /** The answers by route; a test may change them between requests. */
  readonly answers: Map<string, Handler>;
  /** The sockets clients have opened so far, and those of them that are still open. */
  readonly sockets: { dialled: number; open: number };
  /** The routes asked for so far, in order. */
  asked(): string[];
  close(): Promise<void>;
}

/** `body` as an answer that is none of a refusal. */
export const ok = (body: unknown): Answer => ({ body });

/** A refusal as Graylog writes one. */
export const errorAnswer = (status: number, message: string, type = "ApiError"): Answer => ({
  status,
  body: { type, message },
});

/** The answer to a request that is not signed in, which has no text. */
const NOT_SIGNED_IN: Answer = { status: 401, body: "" };
/** The answer of an address the server does not have. */
const NOT_SERVED: Answer = { status: 404, body: "" };

/** A refusal as a gateway writes one. */
export const htmlAnswer = (status: number): Answer => ({
  status,
  headers: { "content-type": "text/html" },
  body: `<html>\r\n<head><title>${status} Refused</title></head>\r\n<body>\r\n<center><h1>${status}</h1></center>\r\n</body>\r\n</html>\r\n`,
});

const API = "/api/";
const ROUTES: Readonly<Record<string, string>> = {
  "views/search/sync": "search",
  streams: "streams",
  "views/fields": "fields",
  system: "system",
  "system/indexer/cluster/health": "storage",
};

function routeOf(pathname: string): string {
  const at = pathname.indexOf(API);
  return at === -1 ? pathname : (ROUTES[pathname.slice(at + API.length)] ?? pathname);
}

/** More requests than any test sends. A client that goes on beyond them is refused, so its test ends. */
const MOST_REQUESTS = 2_000;

export interface FakeServerOptions {
  readonly tls?: ServerOptions;
  /** Whether a request without the fixture's user name and password is refused. */
  readonly signIn?: boolean;
}

/**
 * How long the server keeps an idle connection. A server of the runtime keeps one for 5 seconds from the moment it
 * wrote its answer. A client short of CPU reads that answer seconds later, so the server would close the connection as
 * the next request arrives on it, which a real one, with its two minutes, does not do.
 */
const IDLE_CONNECTION_MS = 120_000;

export async function fakeServer(
  answers: Readonly<Record<string, Handler>> = {},
  { tls, signIn = false }: FakeServerOptions = {},
): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const handlers = new Map(Object.entries(answers));
  const answer = (incoming: IncomingMessage, response: ServerResponse, text: string): void => {
    const url = incoming.url ?? "";
    const recorded: Recorded = {
      method: incoming.method ?? "",
      route: routeOf(new URL(url, "http://fixture").pathname),
      url,
      body: text === "" ? undefined : (JSON.parse(text) as Recorded["body"]),
      headers: incoming.headers as Recorded["headers"],
    };
    requests.push(recorded);
    const refused = signIn && incoming.headers.authorization !== `Basic ${BASIC}`;
    const handler =
      requests.length > MOST_REQUESTS
        ? errorAnswer(500, `More than ${MOST_REQUESTS} requests were sent`)
        : refused
          ? NOT_SIGNED_IN
          : (handlers.get(recorded.route) ?? NOT_SERVED);
    const answered = typeof handler === "function" ? handler(recorded, response) : handler;
    if (answered === undefined) return;
    const { status = 200, headers = {}, body = {} } = answered;
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const listener = (incoming: IncomingMessage, response: ServerResponse): void => {
    const parts: Buffer[] = [];
    incoming.on("data", (part: Buffer) => parts.push(part));
    incoming.on("end", () => answer(incoming, response, Buffer.concat(parts).toString("utf8")));
  };
  const server: Server =
    tls === undefined ? createServer({ maxHeaderSize: 1_048_576 }, listener) : createTlsServer(tls, listener);
  server.keepAliveTimeout = IDLE_CONNECTION_MS;
  const sockets = { dialled: 0, open: 0 };
  server.on("connection", (socket) => {
    sockets.dialled += 1;
    sockets.open += 1;
    socket.once("close", () => {
      sockets.open -= 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    answers: handlers,
    sockets,
    asked: () => requests.map(({ route }) => route),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
