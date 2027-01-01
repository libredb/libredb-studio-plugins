/**
 * An in-process server in the place of an emulator: blobs, queues and tables on three ports that follow each other. It
 * answers what a test hands it for a row of the package's table, a captured answer where the test hands it nothing, and
 * the refusal of an address it does not have otherwise. It records every request.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer, type ServerOptions } from "node:https";
import type { AddressInfo } from "node:net";
import type { Service } from "../../src/account-host";
import type { RowName } from "../../src/requests";
import { bodyOf, captured } from "./captures";
import { ACCOUNT } from "./credentials";

export interface Reply {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string | readonly string[]>>;
  /** An object is sent as JSON, a text and bytes as they are. */
  readonly body?: unknown;
}

export interface Recorded {
  readonly service: Service;
  readonly method: string;
  readonly row: RowName | "unknown";
  /** The address as it was sent, without the account. */
  readonly path: string;
  readonly query: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** A reply, one for each request, or a handler that may take the response over, to stall or break it. */
export type Handler = Reply | ((request: Recorded, response: ServerResponse) => Reply | undefined);

export interface FakeAzure {
  readonly port: number;
  readonly requests: Recorded[];
  /** The answers by row; a test may change them between requests. */
  readonly answers: Map<RowName, Handler>;
  /** The sockets clients have opened so far, and those of them that are still open. */
  readonly sockets: { dialled: number; open: number };
  /** The rows asked for so far, in order. */
  asked(): string[];
  close(): Promise<void>;
}

/** A refusal as the blob and the queue service write one. */
export const refusalXml = (status: number, code: string, message = "Refused."): Reply => ({
  status,
  headers: { "x-ms-error-code": code, "content-type": "application/xml" },
  body: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Error><Code>${code}</Code><Message>${message}\nRequestId:0\nTime:2027-01-01T00:00:00Z</Message></Error>`,
});

const NOT_SERVED: Reply = { status: 404, body: "" };

/** The row of the package's table a request was written from. */
export function rowOf(service: Service, method: string, path: string, query: string): Recorded["row"] {
  const has = (part: string): boolean => `&${query}&`.includes(`&${part}&`);
  if (service === "table") return path === "/Tables" ? "tables" : path.endsWith("()") ? "entities" : "unknown";
  if (service === "queue") {
    if (path.endsWith("/messages")) return "peek";
    return path === "/" && has("comp=list") ? "queues" : method === "HEAD" ? "queue" : "unknown";
  }
  if (path === "/") return has("restype=account") ? "accountInformation" : "containers";
  if (path.indexOf("/", 1) > 0) return method === "HEAD" ? "blob" : "bytes";
  return method === "HEAD" ? "container" : "blobs";
}

/** More requests than any test sends. A client that goes on beyond them is refused, so its test ends. */
const MOST_REQUESTS = 2_000;
/** How long the server keeps an idle connection: longer than a client short of CPU takes to come back. */
const IDLE_CONNECTION_MS = 120_000;
const SERVICES: readonly Service[] = ["blob", "queue", "table"];

const isSas = (name: string): boolean => /^(?:sv|ss|srt|sp|st|se|spr|sig|sr|si|tn|spk|srk|epk|erk)=/.test(name);

async function listen(server: Server, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => resolve(true));
  });
}

const closed = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

export async function fakeAzure(
  answers: Readonly<Partial<Record<RowName, Handler>>> = {},
  { tls }: { readonly tls?: ServerOptions } = {},
): Promise<FakeAzure> {
  const requests: Recorded[] = [];
  const handlers = new Map(Object.entries(answers)) as Map<RowName, Handler>;
  const sockets = { dialled: 0, open: 0 };

  const listener = (service: Service) => (incoming: IncomingMessage, response: ServerResponse) => {
    const address = incoming.url ?? "";
    const at = address.includes("?") ? address.indexOf("?") : address.length;
    const [whole, asked] = [address.slice(0, at), address.slice(at + 1)];
    const path = whole.startsWith(`/${ACCOUNT}`) ? whole.slice(ACCOUNT.length + 1) : whole;
    const query = asked
      .split("&")
      .filter((part) => !isSas(part))
      .join("&");
    const method = incoming.method ?? "";
    const headers = incoming.headers as Recorded["headers"];
    const row = rowOf(service, method, path, query);
    requests.push({ service, method, row, path, query: asked, headers });
    const own = Object.fromEntries(
      ["x-ms-range", "if-match"].flatMap((name) => (headers[name] === undefined ? [] : [[name, headers[name]]])),
    );
    const recorded = captured(JSON.stringify([service, method, path, query, own]));
    const replay: Reply =
      recorded === undefined
        ? NOT_SERVED
        : { status: recorded.status, headers: recorded.headers, body: bodyOf(recorded) };
    const handler =
      requests.length > MOST_REQUESTS
        ? refusalXml(500, "TooManyRequests", `More than ${MOST_REQUESTS} requests were sent.`)
        : row === "unknown"
          ? NOT_SERVED
          : (handlers.get(row) ?? replay);
    const reply = typeof handler === "function" ? handler(requests.at(-1) as Recorded, response) : handler;
    if (reply === undefined) return;
    const { status = 200, headers: more = {}, body = "" } = reply;
    for (const [name, value] of Object.entries(more)) response.setHeader(name, value as string);
    const sent = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
    if (method !== "HEAD") response.setHeader("content-length", Buffer.byteLength(sent));
    response.writeHead(status);
    response.end(method === "HEAD" ? undefined : sent);
  };

  for (;;) {
    const servers = SERVICES.map((service) => {
      const server: Server =
        tls === undefined
          ? createServer({ maxHeaderSize: 1_048_576 }, listener(service))
          : createTlsServer(tls, listener(service));
      server.keepAliveTimeout = IDLE_CONNECTION_MS;
      server.on("connection", (socket) => {
        sockets.dialled += 1;
        sockets.open += 1;
        socket.once("close", () => {
          sockets.open -= 1;
        });
      });
      return server;
    });
    const [first, second, third] = servers as [Server, Server, Server];
    /* oxlint-disable no-await-in-loop -- another three ports are tried only after one of these was taken. */
    await listen(first, 0);
    const { port } = first.address() as AddressInfo;
    const free = (await listen(second, port + 1)) && (await listen(third, port + 2));
    if (free) {
      return {
        port,
        requests,
        answers: handlers,
        sockets,
        asked: () => requests.map(({ row }) => row),
        close: async () => void (await Promise.all(servers.map(closed))),
      };
    }
    await Promise.all(servers.map(closed));
    /* oxlint-enable no-await-in-loop */
  }
}
