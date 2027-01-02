/**
 * An in-process HTTP server in CrateDB's place. It answers what a test hands it for a statement, takes the mark of a
 * run off before it looks, records every request, and answers a statement it was handed nothing for as CrateDB answers
 * one it cannot read.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { withoutMark } from "../../src/mark";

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
  /** The statement without the mark of a run. */
  readonly sql: string;
  /** The statement as it was sent. */
  readonly sent: string;
  readonly args: readonly unknown[] | undefined;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** Which connection it came over, counted from 1. */
  readonly socket: number;
}

/** An answer, one per request, or a handler that may take the response over, to stall or break it. */
export type Handler = Answer | ((request: Recorded, response: ServerResponse) => Answer | undefined);

export interface FakeServer {
  readonly port: number;
  readonly requests: Recorded[];
  /** The answers by statement; the one under `*` is for every other. */
  readonly answers: Map<string, Handler>;
  readonly sockets: { dialled: number; open: number };
  /** The statements that came so far, without the marks and without what an open and the notice ask. */
  executed(): string[];
  close(): Promise<void>;
}

export const markOf = (sent: string): string => sent.slice(0, sent.length - withoutMark(sent).length);

const TYPES: Readonly<Record<string, unknown>> = {
  ...{ boolean: 3, text: 4, real: 7, double: 6, integer: 9, bigint: 10, timestamptz: 11, object: 12, geo_point: 13 },
  ...{ timestamp: 15, interval: 17, timetz: 20, numeric: 22, date: 24, texts: [100, 4], timestamps: [100, 11] },
};

/** A list of rows as CrateDB answers one; a column is `name type`. */
export function table(columns: readonly string[], rows: readonly (readonly unknown[])[] = []): Answer {
  const parts = columns.map((column) => [column.slice(0, column.lastIndexOf(" ")), column.split(" ").at(-1) ?? ""]);
  const types = parts.map(([, type = ""]) => TYPES[type] ?? Number(type));
  return { body: { cols: parts.map(([name]) => name), col_types: types, rows, rowcount: rows.length, duration: 0.5 } };
}

/** The answer to a statement without a result. */
export const done = (rowcount: number): Answer => ({
  body: { cols: [], col_types: [], rows: [[]], rowcount, duration: 0.5 },
});

export const errorAnswer = (status: number, message: string, code: number): Answer => ({
  status,
  body: { error: { message, code } },
});

export const KILLED = errorAnswer(500, "JobKilledException[Job killed. KILL invoked by user: studio]", 5005);
export const NO_SYS = errorAnswer(404, "SchemaUnknownException[Schema 'sys' unknown]", 4045);

export const OPEN = "SELECT version() AS version, current_user AS name, current_schema AS schema";
export const MISSING =
  "SELECT table_schema AS s, table_name AS t, max(partition_ident) AS p, sum(missing_shards) AS n FROM sys.health WHERE missing_shards > 0 GROUP BY 1, 2 ORDER BY 1, 2 LIMIT 21";
export const LOOKUP = "SELECT id FROM sys.jobs WHERE stmt LIKE ? AND username = current_user";

export const opened = (version = "6.5.4", user = "studio", schema = "doc"): Answer =>
  table(["version text", "name text", "schema text"], [[`CrateDB ${version} (built 0a1b2c3/NA, Linux)`, user, schema]]);

export const missing = (...rows: readonly (readonly unknown[])[]): Answer =>
  table(["s text", "t text", "p text", "n bigint"], rows);

const DEFAULTS: Readonly<Record<string, Handler>> = Object.freeze({
  [OPEN]: opened(),
  [MISSING]: missing(),
  [LOOKUP]: table(["id text"]),
});

async function bodyOf(incoming: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of incoming) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

export async function fakeServer(
  answers: Readonly<Record<string, Handler>> = {},
  tls?: { readonly cert: string; readonly key: string; readonly ca?: string; readonly requestCert?: boolean },
): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const handlers = new Map<string, Handler>(Object.entries({ ...DEFAULTS, ...answers }));
  const numbers = new WeakMap<object, number>();
  const sockets = { dialled: 0, open: 0 };
  const respond = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const text = await bodyOf(incoming).catch(() => undefined);
    if (text === undefined) return;
    const { stmt: sent = "", args } = JSON.parse(text === "" ? "{}" : text) as Partial<{
      stmt: string;
      args: readonly unknown[];
    }>;
    const recorded: Recorded = {
      method: incoming.method ?? "",
      address: incoming.url ?? "",
      sql: withoutMark(sent),
      sent,
      args,
      headers: incoming.headers as Recorded["headers"],
      socket: numbers.get(incoming.socket) ?? 0,
    };
    requests.push(recorded);
    const handler =
      handlers.get(recorded.sql) ??
      handlers.get("*") ??
      errorAnswer(400, `SQLParseException[no answer for ${recorded.sql}]`, 4000);
    const answer = typeof handler === "function" ? handler(recorded, response) : handler;
    if (answer === undefined) return;
    const { status = 200, headers = {}, body = {} } = answer;
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const listener = (incoming: IncomingMessage, response: ServerResponse): void => void respond(incoming, response);
  const server: Server = tls === undefined ? createServer(listener) : createTlsServer(tls, listener);
  server.on(tls === undefined ? "connection" : "secureConnection", (socket: object) => {
    numbers.set(socket, sockets.dialled + 1);
    sockets.dialled += 1;
    sockets.open += 1;
    (socket as NodeJS.EventEmitter).once("close", () => {
      sockets.open -= 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    answers: handlers,
    sockets,
    executed: () => requests.map(({ sql }) => sql).filter((sql) => sql !== OPEN && sql !== MISSING),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
