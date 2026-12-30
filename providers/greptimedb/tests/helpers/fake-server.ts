/**
 * An in-process HTTP server in GreptimeDB's place. It answers what a test hands it for a statement, records every
 * request, and answers a statement it was handed nothing for as GreptimeDB answers one it cannot read.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { text as textOf } from "node:stream/consumers";
import type { Answer as ClientAnswer, Send } from "../../src/client";
import { VERSION_QUERY } from "../../src/opening";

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
  /** The body as it was sent. */
  readonly body: string;
  readonly sql: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** An answer, one per request, or a handler that may take the response over, to stall or break it. */
export type Handler = Answer | ((request: Recorded, response: ServerResponse) => Answer | undefined);

export interface FakeServer {
  readonly port: number;
  readonly requests: Recorded[];
  /** The answers by statement, and one under "*" for every other. */
  readonly answers: Map<string, Handler>;
  readonly sockets: { dialled: number; open: number };
  /** The statements that were sent so far without what every open asks. */
  statements(): string[];
  close(): Promise<void>;
}

/** The body of an answer with rows as GreptimeDB writes one; a column is `name Type`. */
export function records(columns: readonly string[], rows: readonly (readonly unknown[])[] = []) {
  const schemas = columns.map((column) => {
    const at = column.indexOf(" ");
    return { name: column.slice(0, at), data_type: column.slice(at + 1) };
  });
  const table = { schema: { column_schemas: schemas }, rows, total_rows: rows.length };
  return { output: [{ records: table }], execution_time_ms: 1 };
}

export const table = (columns: readonly string[], rows: readonly (readonly unknown[])[] = []): Answer => ({
  body: records(columns, rows),
});

export const affected = (count: number): Answer => ({
  body: { output: [{ affectedrows: count }], execution_time_ms: 1 },
});

export const errorAnswer = (status: number, code: number, error: string): Answer => ({
  status,
  body: { code, error, execution_time_ms: 0 },
});

const DEFAULTS: Readonly<Record<string, Handler>> = Object.freeze({
  [VERSION_QUERY]: table(["version String", "signed_in String"], [["1.3.3", "greptime"]]),
  "SELECT 1": table(["Int64(1) Int64"], [[1]]),
});

export async function fakeServer(
  answers: Readonly<Record<string, Handler>> = {},
  tls?: { readonly cert: string; readonly key: string },
): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const handlers = new Map<string, Handler>(Object.entries({ ...DEFAULTS, ...answers }));
  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(incoming.url ?? "", "http://server");
    const body = await textOf(incoming);
    const sql = new URLSearchParams(body).get("sql") ?? "";
    const recorded: Recorded = {
      method: incoming.method ?? "",
      address: incoming.url ?? "",
      path: url.pathname,
      params: Object.fromEntries(url.searchParams),
      body,
      sql,
      headers: incoming.headers as Recorded["headers"],
    };
    requests.push(recorded);
    const handler =
      url.pathname === "/v1/sql"
        ? (handlers.get(sql) ?? handlers.get("*") ?? errorAnswer(400, 2000, `no answer for ${sql}`))
        : { status: 404, body: "" };
    const answer = typeof handler === "function" ? handler(recorded, response) : handler;
    if (answer === undefined) return;
    const { status = 200, headers = {}, body: answered = {} } = answer;
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof answered === "string" ? answered : JSON.stringify(answered));
  };
  const handle = (incoming: IncomingMessage, response: ServerResponse): void => {
    listener(incoming, response).catch(() => response.destroy());
  };
  const server: Server = tls === undefined ? createServer(handle) : createTlsServer(tls, handle);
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
    statements: () => requests.map(({ sql }) => sql).filter((sql) => sql !== VERSION_QUERY),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** A `Send` that answers each statement from `answers`, and records what it was asked. */
export function scripted(answers: (sql: string) => { readonly body: unknown } | Error) {
  const asked: string[] = [];
  const send: Send = async ({ sql }): Promise<ClientAnswer> => {
    asked.push(sql);
    const answer = answers(sql);
    if (answer instanceof Error) throw answer;
    return { body: answer.body, bytes: 1 };
  };
  return { send, asked };
}
