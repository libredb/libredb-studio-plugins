/**
 * An in-process HTTP server in Solr's place. It answers what a test hands it for a route, records every request it
 * received, refuses one that is not signed in where it is told to, and answers a route it was handed nothing for as a
 * real server answers a path it does not have: with an HTML page.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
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
  /** The collection, core or alias the request names. */
  readonly name: string | undefined;
  readonly url: string;
  readonly params: Readonly<Record<string, string>>;
  /** The body as it arrived. */
  readonly text: string;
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

/** `body` with the header every answer of Solr has. */
export const ok = (body: object = {}): Answer => ({ body: { responseHeader: { status: 0, QTime: 1 }, ...body } });

/** A refusal as Solr writes one. */
export const errorAnswer = (status: number, msg: string): Answer => ({
  status,
  body: { responseHeader: { status, QTime: 1 }, error: { msg, code: status, trace: "java.lang.X\n\tat a.b.C(D:1)" } },
});

/** A refusal as the web server in front of Solr's own code writes one. */
export const htmlAnswer = (status: number, headers: Record<string, string> = {}): Answer => ({
  status,
  headers: { "content-type": "text/html;charset=iso-8859-1", ...headers },
  body: `<html>\n<head><title>Error ${status}</title></head>\n<body><h2>HTTP ERROR ${status}</h2></body>\n</html>\n`,
});

/** The routes with a path of their own under a collection's name. */
const NAMED: Readonly<Record<string, string>> = {
  "/select": "select",
  "/update": "update",
  "/schema/uniquekey": "uniqueKey",
  "/schema/fields": "fields",
  "/schema": "schema",
  "/admin/luke": "indexFields",
};
const ACTIONS: Readonly<Record<string, string>> = {
  LIST: "collections",
  LISTALIASES: "aliases",
  COLSTATUS: "collectionSize",
};

function routeOf(path: string, params: Readonly<Record<string, string>>): { route: string; name?: string } {
  if (path === "/admin/info/system") return { route: "system" };
  if (path === "/admin/collections") {
    const named = params.collection === undefined ? {} : { name: params.collection };
    if (params.action === "CLUSTERSTATUS")
      return { route: params.liveNodes ? "liveNodes" : "collectionState", ...named };
    return { route: ACTIONS[params.action ?? ""] ?? path, ...named };
  }
  if (path === "/admin/cores") {
    if (params.core !== undefined) return { route: "coreStatus", name: params.core };
    return { route: params.indexInfo === "false" ? "cores" : "coreSizes" };
  }
  const [, name = "", rest = ""] = /^\/([^/]+)(\/.*)$/.exec(path) ?? [];
  return { route: NAMED[rest] ?? path, name };
}

export interface FakeServerOptions {
  readonly tls?: { readonly cert: string; readonly key: string };
  /** Whether a request without the fixture's credentials is refused. */
  readonly signIn?: boolean;
}

/**
 * How long Solr keeps an idle connection (`idleTimeout` in its `jetty-http.xml`). A server of the runtime keeps one for
 * 5 seconds from the moment it wrote its answer. A client short of CPU reads that answer seconds later, so the server
 * would close the connection as the next request arrives on it, which a real one does not do.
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
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const { pathname, searchParams } = new URL(incoming.url ?? "", "http://fixture");
    const params = Object.fromEntries(searchParams);
    const recorded: Recorded = {
      method: incoming.method ?? "",
      name: undefined,
      ...(pathname.startsWith("/solr/") ? routeOf(pathname.slice("/solr".length), params) : { route: pathname }),
      url: incoming.url ?? "",
      params,
      text: Buffer.concat(chunks).toString("utf8"),
      headers: incoming.headers as Recorded["headers"],
    };
    requests.push(recorded);
    const refused = signIn && incoming.headers.authorization !== `Basic ${BASIC}`;
    const handler = refused
      ? htmlAnswer(401, { "www-authenticate": 'Basic realm="solr"' })
      : (handlers.get(recorded.route) ?? htmlAnswer(404));
    const answer = typeof handler === "function" ? handler(recorded, response) : handler;
    if (answer === undefined) return;
    const { status = 200, headers = {}, body = {} } = answer;
    response.writeHead(status, { "content-type": "application/json;charset=utf-8", ...headers });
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
