/**
 * An in-process HTTP server in the place of a SPARQL endpoint. It answers what a test hands it for a query, records
 * every request it received, and refuses one that is not signed in where it is told to.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer, type ServerOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { N_TRIPLES, SPARQL_JSON } from "./answers";
import { BASIC } from "./credentials";

export interface Answer {
  readonly status?: number;
  /** One of undefined leaves the header out. */
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly body?: string;
}

export interface Recorded {
  readonly method: string;
  readonly url: string;
  /** The text of the query. */
  readonly query: string;
  readonly form: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** An answer, or a handler that takes the response over, to stall or break it. */
export type Handler = Answer | ((request: Recorded, response: ServerResponse) => Answer | undefined);

export interface FakeEndpoint {
  readonly port: number;
  readonly requests: Recorded[];
  /** What answers the next requests; a test may change it between them. */
  handler: Handler;
  /** The sockets clients have opened so far, and those of them that are still open. */
  readonly sockets: { dialled: number; open: number };
  close(): Promise<void>;
}

/** An answer in the JSON of the protocol. */
export const json = (body: string, headers: Answer["headers"] = {}, status = 200): Answer => ({
  status,
  headers: { "content-type": SPARQL_JSON, ...headers },
  body,
});

export const triples = (body: string): Answer => ({ headers: { "content-type": N_TRIPLES }, body });

export const plain = (status: number, body: string, headers: Answer["headers"] = {}): Answer => ({
  status,
  headers: { "content-type": "text/plain;charset=utf-8", ...headers },
  body,
});

export const html = (status: number, body = `<html><head><title>${status}</title></head></html>`): Answer => ({
  status,
  headers: { "content-type": "text/html" },
  body,
});

export interface EndpointOptions {
  readonly tls?: ServerOptions;
  /** Whether a request without the fixture's user name and password is refused. */
  readonly signIn?: boolean;
}

/**
 * How long the server keeps an idle connection. The runtime's own 5 seconds end while a client short of CPU still reads
 * the answer, and the next request would arrive on a closed connection.
 */
const IDLE_CONNECTION_MS = 120_000;

export async function fakeEndpoint(
  handler: Handler,
  { tls, signIn = false }: EndpointOptions = {},
): Promise<FakeEndpoint> {
  const requests: Recorded[] = [];
  const sockets = { dialled: 0, open: 0 };
  const state = { handler };
  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of incoming) chunks.push(chunk as Buffer);
    } catch {
      // The client went away in the middle of its request.
      return;
    }
    const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
    const recorded: Recorded = {
      method: incoming.method ?? "",
      url: incoming.url ?? "",
      query: form.query ?? "",
      form,
      headers: incoming.headers as Recorded["headers"],
    };
    requests.push(recorded);
    const refused = signIn && incoming.headers.authorization !== `Basic ${BASIC}`;
    const next = refused ? plain(401, "no", { "www-authenticate": 'Basic realm="kb"' }) : state.handler;
    const answer = typeof next === "function" ? next(recorded, response) : next;
    if (answer === undefined) return;
    const { status = 200, headers = {}, body = "" } = answer;
    const sent = Object.entries(headers).filter((each): each is [string, string] => each[1] !== undefined);
    response.writeHead(status, Object.fromEntries(sent));
    response.end(body);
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
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    sockets,
    get handler() {
      return state.handler;
    },
    set handler(next) {
      state.handler = next;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
