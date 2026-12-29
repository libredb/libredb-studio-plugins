/**
 * An in-process HTTP server in QuestDB's place. It answers what a test hands it for a statement, takes the mark of a
 * run off before it looks, records every request, and answers a statement it was handed nothing for as QuestDB answers
 * one it cannot read.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { EFFECTS, READS } from "../../src/functions";

export interface Answer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** An object is sent as JSON, a string as it is. */
  readonly body?: unknown;
}

export interface Recorded {
  readonly method: string;
  /** The path and the query as they were sent. */
  readonly address: string;
  /** The path without its query. */
  readonly path: string;
  /** The statement without the mark of a run. */
  readonly sql: string | undefined;
  /** The statement as it was sent. */
  readonly sent: string | undefined;
  readonly params: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** An answer, one per request, or a handler that may take the response over, to stall or break it. */
export type Handler = Answer | ((request: Recorded, response: ServerResponse) => Answer | undefined);

export interface FakeServer {
  readonly port: number;
  readonly requests: Recorded[];
  /** The answers by name: `settings`, `exec <statement>` and `validate <statement>`, or one for a whole route. */
  readonly answers: Map<string, Handler>;
  readonly sockets: { dialled: number; open: number };
  /** The statements `/exec` was sent so far, without the marks and without what every open asks. */
  executed(): string[];
  close(): Promise<void>;
}

const MARK = /^\/\* libredb-[0-9a-f]{16} \*\/ /;

export const markOf = (sent: string | undefined): string => MARK.exec(sent ?? "")?.[0] ?? "";

/** A list of rows as QuestDB answers one; a column is `name TYPE`. */
export function table(columns: readonly string[], dataset: readonly (readonly unknown[])[] = []): Answer {
  const head = columns.map((column) => {
    const at = column.lastIndexOf(" ");
    return { name: column.slice(0, at), type: column.slice(at + 1) };
  });
  return { body: { query: "", columns: head, timestamp: -1, dataset, count: dataset.length } };
}

export const errorAnswer = (status: number, error: string, position: number | string = 0): Answer => ({
  status,
  body: { query: "", error, position },
});

/** What the server says a statement is, without running it. */
export const isKind = (queryType: string): Answer => ({ body: { queryType } });
export const isRead: Answer = { body: { query: "", columns: [{ name: "x", type: "INT" }], timestamp: -1 } };

export const settings = (config: Readonly<Record<string, unknown>> = {}): Answer => ({
  body: {
    config: {
      "release.type": "OSS",
      "release.version": "10.4.0",
      "acl.enabled": true,
      "accepting.writes": ["tcp", "http", "pgwire"],
      ...config,
    },
  },
});

export const FUNCTIONS = "SELECT DISTINCT name FROM functions() LIMIT 5001";

const DEFAULTS: Readonly<Record<string, Handler>> = Object.freeze({
  settings: settings(),
  "exec SELECT 1": table(["1 INT"], [[1]]),
  [`exec ${FUNCTIONS}`]: table(
    ["name STRING"],
    [...READS, ...EFFECTS].map((name) => [name]),
  ),
});

const ROUTES: Readonly<Record<string, string>> = {
  "/settings": "settings",
  "/exec": "exec",
  "/api/v1/sql/validate": "validate",
};

export async function fakeServer(
  answers: Readonly<Record<string, Handler>> = {},
  tls?: { readonly cert: string; readonly key: string },
): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const handlers = new Map<string, Handler>(Object.entries({ ...DEFAULTS, ...answers }));
  const listener = (incoming: IncomingMessage, response: ServerResponse): void => {
    const url = new URL(incoming.url ?? "", "http://server");
    const params = Object.fromEntries(url.searchParams);
    const { query: sent } = params;
    const sql = sent?.replace(MARK, "");
    const recorded: Recorded = {
      method: incoming.method ?? "",
      address: incoming.url ?? "",
      path: url.pathname,
      sql,
      sent,
      params,
      headers: incoming.headers as Recorded["headers"],
    };
    requests.push(recorded);
    const route = ROUTES[url.pathname] ?? "";
    const handler =
      handlers.get(`${route} ${sql}`) ??
      handlers.get(route) ??
      (route === "" ? { status: 404, body: "Not Found\r\n" } : errorAnswer(400, `no answer for ${sql}`));
    const answer = typeof handler === "function" ? handler(recorded, response) : handler;
    if (answer === undefined) return;
    const { status = 200, headers = {}, body = {} } = answer;
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const options = { maxHeaderSize: 4 * 1_048_576 };
  const server: Server = tls === undefined ? createServer(options, listener) : createTlsServer(tls, listener);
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
    executed: () =>
      requests
        .filter(({ path, sql }) => path === "/exec" && sql !== "SELECT 1" && sql !== FUNCTIONS)
        .map(({ sql }) => sql ?? ""),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
