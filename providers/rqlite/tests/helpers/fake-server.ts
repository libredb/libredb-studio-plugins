/**
 * An in-process HTTP server in rqlite's place. It answers what a test hands it for a statement, records every request,
 * and answers a statement it was handed nothing for as SQLite answers one it cannot read.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer, type ServerOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { EFFECTS, MODULES, READS } from "../../src/functions";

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
  readonly path: string;
  readonly params: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** The body as it was sent. */
  readonly text: string;
  readonly statements: readonly string[];
}

/** An answer to a whole request, or a handler that may take the response over, to stall or break it. */
export type Handler = Answer | ((request: Recorded, response: ServerResponse) => Answer | undefined);

export interface FakeServer {
  readonly port: number;
  readonly requests: Recorded[];
  /** What a statement comes to, by its text. */
  readonly results: Map<string, object>;
  /** The answer of a whole route, by its path; it goes before `results`, also for an open. */
  readonly routes: Map<string, Handler>;
  readonly sockets: { dialled: number; open: number };
  /** The statements that were sent so far, without the one of the open. */
  sent(): string[];
  close(): Promise<void>;
}

/** Rows as rqlite answers them; a column is `name type`. */
export function table(columns: readonly string[], values: readonly (readonly unknown[])[] = []): object {
  const named = columns.map((column) => column.split(/ (?=\S*$)/));
  return {
    types: named.map(([, type = ""]) => type),
    columns: named.map(([name]) => name),
    ...(values.length === 0 ? {} : { values }),
  };
}

export const OPENS = "SELECT sqlite_version() AS version";
export const LISTS_FUNCTIONS = "SELECT name FROM pragma_function_list UNION SELECT name FROM pragma_module_list";
export const VERSION = { "x-rqlite-version": "v10.11.1" };

const KNOWN: Readonly<Record<string, object>> = {
  [OPENS]: table(["version text"], [["3.55.0"]]),
  "SELECT 1": table(["1 integer"], [[1]]),
  [LISTS_FUNCTIONS]: table(
    ["name text"],
    [...READS, ...EFFECTS, ...MODULES, "pragma_function_list"].map((name) => [name]),
  ),
};

export interface Setup {
  readonly results?: Readonly<Record<string, object>>;
  readonly routes?: Readonly<Record<string, Handler>>;
  readonly tls?: ServerOptions;
}

async function textOf(incoming: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of incoming) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

export async function fakeServer({ results = {}, routes = {}, tls }: Setup = {}): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const known = new Map<string, object>(Object.entries({ ...KNOWN, ...results }));
  const handlers = new Map<string, Handler>(Object.entries(routes));
  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(incoming.url ?? "", "http://server");
    const text = await textOf(incoming).catch(() => undefined);
    if (text === undefined) return;
    const recorded: Recorded = {
      method: incoming.method ?? "",
      address: incoming.url ?? "",
      path: url.pathname,
      params: Object.fromEntries(url.searchParams),
      headers: incoming.headers as Recorded["headers"],
      text,
      statements: text === "" ? [] : (JSON.parse(text) as string[]),
    };
    requests.push(recorded);
    const handler = handlers.get(url.pathname);
    const answer = typeof handler === "function" ? handler(recorded, response) : (handler ?? answerOf(recorded));
    if (answer === undefined) return;
    const { status = 200, headers = VERSION, body = "" } = answer;
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const answerOf = ({ statements }: Recorded): Answer =>
    statements.length === 0
      ? { status: 401 }
      : { body: { results: statements.map((each) => known.get(each) ?? { error: `no answer for ${each}` }) } };
  const listens = (incoming: IncomingMessage, response: ServerResponse) => void listener(incoming, response);
  const server: Server = tls === undefined ? createServer(listens) : createTlsServer(tls, listens);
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
    results: known,
    routes: handlers,
    sockets,
    sent: () => requests.flatMap(({ statements }) => statements).filter((each) => each !== OPENS),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
