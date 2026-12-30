/**
 * An in-process HTTP server in Harper's place. It answers what a test hands it for a statement or an operation, records
 * every request, refuses every sign-in but the one of the tests, and answers a statement it was handed nothing for as
 * Harper answers one it cannot read.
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
  /** The path and the query as they were sent. */
  readonly address: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** The body as it was sent. */
  readonly text: string;
  readonly operation: string;
  /** The statement of a request that runs one. */
  readonly sql: string | undefined;
  /** What a request asks to be lowered to. */
  readonly impersonate: unknown;
}

/** An answer to a request, or a handler that may take the response over, to stall or break it. */
export type Handler = Answer | ((request: Recorded, response: ServerResponse) => Answer | undefined);

export interface FakeServer {
  readonly port: number;
  readonly requests: Recorded[];
  /** What a statement comes to, by its text. */
  readonly results: Map<string, Handler>;
  /** The answer of an operation, by its name; it goes before `results`. */
  readonly operations: Map<string, Handler>;
  readonly sockets: { dialled: number; open: number };
  /** The statements that were sent so far. */
  sent(): string[];
  close(): Promise<void>;
}

const NOT_AUTHORIZED = "This operation is not authorized due to role restrictions and/or invalid database items";

/** Harper's refusal of what a role lacks. */
export const denied = (lacking: readonly unknown[], absent: readonly unknown[] = []): Answer => ({
  status: 403,
  body: { error: NOT_AUTHORIZED, unauthorized_access: lacking, invalid_schema_items: absent },
});

export const notPermitted = (operation: string): Answer =>
  denied([`Operation '${operation}' is not permitted for this role's operations configuration`]);

/** The answer to `user_info` for a user whose role has `permission`. */
export const userOf = (permission: object): Answer => ({
  body: { active: true, username: "ada", role: { role: "one", permission, id: "one" } },
});

const LOGIN_FAILED: Answer = { status: 401, body: { error: "Login failed" } };
const SUPER_USER = userOf({ super_user: true });
const LOWERED: Answer = { body: { username: "ada", active: true, _impersonated: true, _impersonatedBy: "ada" } };

const KNOWN: Readonly<Record<string, Handler>> = {
  user_info: ({ impersonate }) => (impersonate === undefined ? SUPER_USER : LOWERED),
  registration_info: { body: { version: "5.4.6", deprecated: true } },
  describe_all: { body: {} },
};

export interface Setup {
  readonly results?: Readonly<Record<string, Handler>>;
  readonly operations?: Readonly<Record<string, Handler>>;
  readonly tls?: ServerOptions;
  /** The one sign-in it takes, as the header holds it. */
  readonly signIn?: string;
}

async function textOf(incoming: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of incoming) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

export async function fakeServer({
  results = {},
  operations = {},
  tls,
  signIn = BASIC,
}: Setup = {}): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const known = new Map<string, Handler>(Object.entries({ "SELECT 1": { body: [{ "1": 1 }] }, ...results }));
  const handlers = new Map<string, Handler>(Object.entries(operations));
  const handlerOf = ({ operation, sql }: Recorded): Handler =>
    handlers.get(operation) ??
    (sql === undefined ? KNOWN[operation] : known.get(sql)) ?? {
      status: 400,
      body: { error: sql === undefined ? `Operation '${operation}' not found` : `no answer for ${sql}` },
    };
  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const text = await textOf(incoming).catch(() => undefined);
    if (text === undefined) return;
    const { operation, sql, impersonate } = JSON.parse(text) as Record<string, string>;
    const recorded: Recorded = {
      method: incoming.method ?? "",
      address: incoming.url ?? "",
      headers: incoming.headers as Recorded["headers"],
      text,
      operation: operation ?? "",
      sql,
      impersonate,
    };
    requests.push(recorded);
    const handler = recorded.headers.authorization === `Basic ${signIn}` ? handlerOf(recorded) : LOGIN_FAILED;
    const answer = typeof handler === "function" ? handler(recorded, response) : handler;
    if (answer === undefined) return;
    const { status = 200, headers = {}, body = "" } = answer;
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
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
    operations: handlers,
    sockets,
    sent: () => requests.flatMap(({ sql }) => (sql === undefined ? [] : [sql])),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
