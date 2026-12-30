/**
 * An in-process HTTP server in Manticore's place. It answers what a test hands it for a statement, gives each socket a
 * number of its own as the server does, records every request, and answers a statement it was handed nothing for as the
 * server answers one it cannot read.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";

export interface Answer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** Sent as it is. */
  readonly body?: string;
}

export interface Recorded {
  readonly method: string;
  readonly address: string;
  readonly body: string;
  /** The statement as it was sent. */
  readonly sql: string;
  /** The number of its connection. */
  readonly connection: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** An answer, one per request, or a handler that may take the response over, to stall or break it. */
export type Handler = Answer | ((request: Recorded, response: ServerResponse) => Answer | undefined);

export interface FakeServer {
  readonly port: number;
  readonly requests: Recorded[];
  /** The answers by statement; `KILL` is the one of each KILL. */
  readonly answers: Map<string, Handler>;
  readonly sockets: { dialled: number; open: number };
  /** The statements that were sent so far, without what an open and each run ask. */
  sent(): string[];
  close(): Promise<void>;
}

type Cells = readonly unknown[];

/** One set of rows as the server writes it; a column is `name type`, a cell its JSON or, as `{ bare }`, as it is. */
export function set(columns: readonly string[], rows: readonly Cells[] = [], more: { warning?: string } = {}): string {
  const heads = columns.map((column) => {
    const at = column.lastIndexOf(":");
    return at === -1 ? [column, "string"] : [column.slice(0, at), column.slice(at + 1)];
  });
  const cell = (value: unknown): string =>
    typeof value === "object" && value !== null && "bare" in value ? String(value.bare) : JSON.stringify(value);
  const data = rows.map(
    (row) => `{${row.map((value, at) => `${JSON.stringify(heads[at]?.[0])}:${cell(value)}`).join()}}`,
  );
  const head = heads.map(([name, type]) => JSON.stringify({ [name as string]: { type } }));
  return `{\n"columns":[${head.join()}],\n"data":[\n${data.join(",\n")}\n],\n"total":${rows.length},\n"error":"",\n"warning":${JSON.stringify(more.warning ?? "")}\n}`;
}

export const sets = (...each: readonly string[]): Answer => ({ body: `[${each.join(",\n")}]` });
export const table = (columns: readonly string[], rows: readonly Cells[] = []): Answer => sets(set(columns, rows));
export const written = (total = 1, warning = ""): Answer => ({
  body: `[{"total":${total},"error":"","warning":${JSON.stringify(warning)}}]`,
});
export const errorAnswer = (error: string, status = 500): Answer => ({ status, body: JSON.stringify({ error }) });
export const DENIED = errorAnswer("Permission denied for user 'x'", 403);

/** What stands behind a search. */
export const meta = (found: number, more: Readonly<Record<string, string>> = {}): string =>
  set(
    ["Variable_name", "Value"],
    [
      ["total", String(found)],
      ["total_found", String(found)],
      ["total_relation", "eq"],
      ["time", "0.000"],
      ...Object.entries(more),
    ],
  );

export const VERSION = "SELECT VERSION()";
export const CONNECTION_ID = "SELECT CONNECTION_ID()";
export const versionIs = (version: string): Answer =>
  table(["version()"], [[`${version} 9d4cd4df2@26112010 (columnar 14.5.8 12f86b4@26111616) (buddy v4.4.11)`]]);

const DEFAULTS: Readonly<Record<string, Handler>> = Object.freeze({
  [VERSION]: versionIs("32.1.3"),
  [CONNECTION_ID]: ({ connection }: Recorded) => table(["connection_id():long"], [[connection]]),
  KILL: written(),
});

export async function fakeServer(
  answers: Readonly<Record<string, Handler>> = {},
  tls?: { readonly cert: string; readonly key: string },
): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const handlers = new Map<string, Handler>(Object.entries({ ...DEFAULTS, ...answers }));
  const connections = new WeakMap<object, number>();
  let last = 100;
  const respond = (incoming: IncomingMessage, response: ServerResponse, body: string): void => {
    const recorded: Recorded = {
      method: incoming.method ?? "",
      address: incoming.url ?? "",
      body,
      sql: new URLSearchParams(body).get("query") ?? "",
      connection: connections.get(incoming.socket) ?? 0,
      headers: incoming.headers as Recorded["headers"],
    };
    requests.push(recorded);
    const { sql } = recorded;
    const handler =
      handlers.get(sql) ??
      handlers.get(sql.startsWith("KILL ") ? "KILL" : "*") ??
      errorAnswer(`P01: syntax error, unexpected identifier near '${sql}'`);
    const answer = typeof handler === "function" ? handler(recorded, response) : handler;
    if (answer === undefined) return;
    const { status = 200, headers = {}, body: text = "" } = answer;
    response.writeHead(status, { "content-type": "application/json; charset=UTF-8", ...headers });
    response.end(text);
  };
  const listener = (incoming: IncomingMessage, response: ServerResponse): void => {
    const parts: Buffer[] = [];
    incoming.on("data", (part: Buffer) => parts.push(part));
    incoming.on("end", () => respond(incoming, response, Buffer.concat(parts).toString("utf8")));
  };
  const server: Server = tls === undefined ? createServer(listener) : createTlsServer(tls, listener);
  const sockets = { dialled: 0, open: 0 };
  server.on("connection", (socket) => {
    sockets.dialled += 1;
    sockets.open += 1;
    connections.set(socket, ++last);
    socket.once("close", () => {
      sockets.open -= 1;
    });
  });
  if (tls !== undefined) server.on("secureConnection", (socket) => connections.set(socket, ++last));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    answers: handlers,
    sockets,
    sent: () => requests.map(({ sql }) => sql).filter((sql) => sql !== VERSION && sql !== CONNECTION_ID),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
