/**
 * An in-process HTTP server in VictoriaLogs's place. It answers what a test hands it for a route, records every request
 * it received, refuses one that is not signed in where it is told to, and answers a route it was handed nothing for as
 * a real server answers an address it does not have.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer, type ServerOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { VICTORIALOGS_ROUTES } from "../../src/routes";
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
  /** Those of the form of a POST, or of the address. */
  readonly params: Readonly<Record<string, string>>;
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

/** An answer of a route that lists, as VictoriaLogs writes one. */
export const list = (...values: readonly string[]): Answer => ({
  body: { values: values.map((value) => ({ value, hits: 1 })) },
});

/** The answer of a query: an object of JSON in each line. */
export const rows = (...each: readonly object[]): Answer => ({
  headers: { "content-type": "application/stream+json" },
  body: each.map((row) => `${JSON.stringify(row)}\n`).join(""),
});

/** A refusal as VictoriaLogs writes one. */
export const errorAnswer = (status: number, text: string): Answer => ({
  status,
  headers: { "content-type": "text/plain; charset=utf-8" },
  body: `${text}\n`,
});

/** A refusal as a gateway writes one. */
export const htmlAnswer = (status: number): Answer => ({
  status,
  headers: { "content-type": "text/html" },
  body: `<html>\r\n<head><title>${status} Refused</title></head>\r\n<body>\r\n<center><h1>${status}</h1></center>\r\n</body>\r\n</html>\r\n`,
});

const API = "/select/";
const ROUTES: ReadonlyMap<string, string> = new Map(
  Object.entries(VICTORIALOGS_ROUTES).map(([name, { path }]) => [path, name]),
);

function routeOf(pathname: string): string {
  const at = pathname.indexOf(API);
  return (at === -1 ? undefined : ROUTES.get(pathname.slice(at + API.length))) ?? pathname;
}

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
  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of incoming) chunks.push(chunk as Buffer);
    } catch {
      // The client went away in the middle of its request.
      return;
    }
    const { pathname, searchParams } = new URL(incoming.url ?? "", "http://fixture");
    const sent =
      incoming.method === "POST" ? new URLSearchParams(Buffer.concat(chunks).toString("utf8")) : searchParams;
    const recorded: Recorded = {
      method: incoming.method ?? "",
      route: routeOf(pathname),
      url: incoming.url ?? "",
      params: Object.fromEntries(sent),
      headers: incoming.headers as Recorded["headers"],
    };
    requests.push(recorded);
    const refused = signIn && incoming.headers.authorization !== `Basic ${BASIC}`;
    const handler = refused
      ? errorAnswer(401, "no")
      : (handlers.get(recorded.route) ?? errorAnswer(400, `unsupported path requested: "${pathname}"`));
    const answer = typeof handler === "function" ? handler(recorded, response) : handler;
    if (answer === undefined) return;
    const { status = 200, headers = {}, body = {} } = answer;
    response.writeHead(status, { "content-type": "application/json; charset=UTF-8", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const server: Server = tls === undefined ? createServer(listener) : createTlsServer(tls, listener);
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
