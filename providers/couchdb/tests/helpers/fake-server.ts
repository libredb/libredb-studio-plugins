/**
 * An in-process HTTP server in CouchDB's place. It answers what a test hands it for a method and a path, records every
 * request it received, and answers an address it was handed nothing for as CouchDB answers one it does not have.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";

export interface Answer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** An object or a list is sent as JSON, a string as it is. */
  readonly body?: unknown;
}

export interface Recorded {
  /** The method, a space and the path with its query. */
  readonly target: string;
  /** The body's JSON, or undefined for a request without one. */
  readonly body: unknown;
  /** The body as it was written. */
  readonly text: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** An answer, one per request, or a handler that takes the response over, to stall or break it. */
export type Handler = Answer | ((request: Recorded, response: ServerResponse) => Answer | undefined);

export interface FakeServer {
  readonly port: number;
  readonly requests: Recorded[];
  /** The answers by target; a test may change them between requests. */
  readonly answers: Map<string, Handler>;
  /** The sockets clients have opened so far, and those of them that are still open. */
  readonly sockets: { dialled: number; open: number };
  /** The targets asked for so far, in order. */
  asked(): string[];
  close(): Promise<void>;
}

/** An error as CouchDB writes one. */
export function errorAnswer(status: number, error: string, reason: string): Answer {
  return { status, body: { error, reason } };
}

/** What every open asks for. */
export const OPENS: Readonly<Record<string, Handler>> = Object.freeze({
  "GET /_session": { body: { ok: true, userCtx: { name: "fixture-user", roles: ["_admin"] } } },
  "GET /": { body: { couchdb: "Welcome", version: "3.5.4" } },
});

export async function fakeServer(
  answers: Readonly<Record<string, Handler>> = {},
  tls?: { readonly cert: string; readonly key: string },
): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const handlers = new Map<string, Handler>(Object.entries(answers));
  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const target = `${incoming.method} ${incoming.url}`;
    const headers = incoming.headers as Recorded["headers"];
    const recorded: Recorded = { target, body: text === "" ? undefined : JSON.parse(text), text, headers };
    requests.push(recorded);
    const handler = handlers.get(target) ?? errorAnswer(404, "not_found", "missing");
    const answer = typeof handler === "function" ? handler(recorded, response) : handler;
    if (answer === undefined) return;
    const { status = 200, headers: sent = {}, body = {} } = answer;
    response.writeHead(status, { "content-type": "application/json", ...sent });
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
    answers: handlers,
    sockets,
    asked: () => requests.map(({ target }) => target),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
