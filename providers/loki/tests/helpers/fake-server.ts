/**
 * An in-process HTTP server in Loki's place. It answers what a test hands it for a route, records every request it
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
  /** The label the address names. */
  readonly label: string | undefined;
  readonly url: string;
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

/** `data` in the envelope most answers of Loki have; an empty list leaves it out there. */
export const ok = (data?: unknown): Answer => ({ body: { status: "success", ...(data === undefined ? {} : { data }) } });

/** A refusal as Loki writes one. */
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

const API = "/loki/api/v1/";
const ROUTES: Readonly<Record<string, string>> = {
  query_range: "queryRange",
  query: "query",
  labels: "labels",
  series: "series",
  detected_fields: "detectedFields",
  detected_labels: "detectedLabels",
  "status/buildinfo": "buildInfo",
  "drilldown-limits": "limits",
};

function routeOf(pathname: string): { readonly route: string; readonly label?: string } {
  const at = pathname.indexOf(API);
  if (at === -1) return { route: pathname };
  const rest = pathname.slice(at + API.length);
  const label = /^label\/([^/]+)\/values$/.exec(rest)?.[1];
  return label === undefined ? { route: ROUTES[rest] ?? pathname } : { route: "labelValues", label };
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
  const listener = (incoming: IncomingMessage, response: ServerResponse): void => {
    incoming.resume();
    const { pathname, searchParams } = new URL(incoming.url ?? "", "http://fixture");
    const recorded: Recorded = {
      method: incoming.method ?? "",
      label: undefined,
      ...routeOf(pathname),
      url: incoming.url ?? "",
      params: Object.fromEntries(searchParams),
      headers: incoming.headers as Recorded["headers"],
    };
    requests.push(recorded);
    const refused = signIn && incoming.headers.authorization !== `Basic ${BASIC}`;
    const handler = refused
      ? errorAnswer(401, "no")
      : (handlers.get(recorded.route) ?? errorAnswer(404, "404 page not found"));
    const answer = typeof handler === "function" ? handler(recorded, response) : handler;
    if (answer === undefined) return;
    const { status = 200, headers = {}, body = {} } = answer;
    response.writeHead(status, { "content-type": "application/json; charset=UTF-8", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const server: Server =
    tls === undefined
      ? createServer({ maxHeaderSize: 1_048_576 }, listener)
      : createTlsServer(tls, listener);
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
