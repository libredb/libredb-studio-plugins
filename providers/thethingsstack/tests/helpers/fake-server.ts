/**
 * An in-process HTTP server in The Things Stack's place. It answers what a test hands it for a path, records every
 * request it received, and answers an unknown path as the real server does.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";

export interface Answer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** An object is sent as JSON, a string as it is. */
  readonly body?: unknown;
}

/** An answer, one per request, or a handler that takes the response over, to stall or break it. */
export type Handler = Answer | ((request: Recorded, response: ServerResponse) => Answer | undefined);

export interface Recorded {
  readonly method: string;
  readonly pathname: string;
  readonly params: URLSearchParams;
  readonly authorization: string | undefined;
}

export interface FakeServer {
  readonly port: number;
  readonly requests: Recorded[];
  /** The answers by path, without the `/api/v3` prefix; a test may change them between requests. */
  readonly answers: Record<string, Handler>;
  /** The sockets clients have opened so far, and those of them that are still open. */
  readonly sockets: { dialled: number; open: number };
  close(): Promise<void>;
}

/** The server's answer to a route it does not have. */
const UNKNOWN_ROUTE: Answer = { status: 404, body: { code: 5, message: "Not Found" } };

/** An error body as the server writes one, `name` as `<namespace>:<name>`. */
export function errorAnswer(status: number, name: string, attributes: Record<string, unknown> = {}): Answer {
  const at = name.lastIndexOf(":");
  const [namespace, short] = [name.slice(0, at), name.slice(at + 1)];
  return {
    status,
    body: {
      code: 5,
      message: `error:${name} (server text of ${short})`,
      details: [
        {
          "@type": "type.googleapis.com/ttn.lorawan.v3.ErrorDetails",
          namespace,
          name: short,
          message_format: `server text of ${short}`,
          attributes,
          correlation_id: "0123456789abcdef0123456789abcdef",
          code: 5,
        },
      ],
    },
  };
}

export async function fakeServer(
  answers: Record<string, Handler> = {},
  tls?: { readonly cert: string; readonly key: string },
): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const listener = (incoming: IncomingMessage, response: ServerResponse): void => {
    const url = new URL(incoming.url ?? "/", "http://fake");
    const recorded: Recorded = {
      method: incoming.method ?? "",
      pathname: url.pathname,
      params: url.searchParams,
      authorization: incoming.headers.authorization,
    };
    requests.push(recorded);
    const handler = answers[url.pathname.replace(/^\/api\/v3/, "")] ?? UNKNOWN_ROUTE;
    const answer = typeof handler === "function" ? handler(recorded, response) : handler;
    if (answer === undefined) return;
    const { status = 200, headers = {}, body = {} } = answer;
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const server: Server = tls === undefined ? createServer(listener) : createTlsServer(tls, listener);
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
    answers,
    sockets,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
