/**
 * An in-process HTTP server in DynamoDB's place. It answers what a test hands it for an operation, records every
 * request it received, refuses one whose signature is not the credentials' own, and answers an operation it was
 * handed nothing for as a real server answers one it does not have.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { sigV4Signer } from "@libredb/provider-sdk/net";
import { ACCESS_KEY_ID, SECRET_ACCESS_KEY } from "./credentials";

type Body = Readonly<Record<string, unknown>>;

export interface Answer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** An object is sent as JSON, a string as it is. */
  readonly body?: unknown;
}

export interface Recorded {
  readonly operation: string;
  readonly body: Body;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** An answer, one per request, or a handler that takes the response over, to stall or break it. */
export type Handler = Answer | ((request: Recorded, response: ServerResponse) => Answer | undefined);

export interface FakeServer {
  readonly port: number;
  readonly requests: Recorded[];
  /** The answers by operation; a test may change them between requests. */
  readonly answers: Record<string, Handler>;
  /** The sockets clients have opened so far, and those of them that are still open. */
  readonly sockets: { dialled: number; open: number };
  /** The operations asked for so far, in order. */
  asked(): string[];
  close(): Promise<void>;
}

/** An error as DynamoDB writes one. */
export function errorAnswer(code: string, message: string, status = 400): Answer {
  return { status, body: { __type: `com.amazonaws.dynamodb.v20120810#${code}`, message } };
}

/** Whether the request carries the signature of the fixture's credentials over what it sent, for the service. */
function signed(incoming: IncomingMessage, body: string): boolean {
  const { authorization = "", host = "", "x-amz-date": date, "x-amz-security-token": token } = incoming.headers;
  const region = /^AWS4-HMAC-SHA256 Credential=[^/]+\/\d{8}\/([^/]+)\//.exec(authorization)?.[1];
  const at = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(String(date));
  if (region === undefined || at === null) return false;
  const [, year, month, day, hour, minute, second] = at;
  const signer = sigV4Signer({
    credentials: {
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
      ...(token === undefined ? {} : { sessionToken: String(token) }),
    },
    region,
    service: "dynamodb",
    clock: () => new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`),
  });
  const headers = incoming.headers as Readonly<Record<string, string>>;
  const expected = signer.sign({ method: "POST", host, path: incoming.url ?? "", query: "", headers, body });
  return incoming.method === "POST" && authorization === expected.authorization;
}

/**
 * How long the fake server keeps an idle connection: as DynamoDB Local does, the shortest of the servers measured. The
 * runtime's own bound is 5 seconds, and it closes a second later. A client whose event loop was busy for that long has
 * not yet closed the connection itself, and its next request meets the close and fails with ECONNRESET.
 */
const IDLE_CONNECTION_MS = 30_000;

export async function fakeServer(
  answers: Record<string, Handler> = {},
  tls?: { readonly cert: string; readonly key: string },
): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const operation = String(incoming.headers["x-amz-target"]).replace("DynamoDB_20120810.", "");
    const headers = incoming.headers as Recorded["headers"];
    const recorded: Recorded = { operation, body: JSON.parse(text) as Body, headers };
    requests.push(recorded);
    const handlers = new Map(Object.entries(answers));
    const handler = signed(incoming, text)
      ? (handlers.get(operation) ?? errorAnswer("UnknownOperationException", "An unknown operation was requested."))
      : errorAnswer("InvalidSignatureException", "The request signature does not match.");
    const answer = typeof handler === "function" ? handler(recorded, response) : handler;
    if (answer === undefined) return;
    const { status = 200, headers: sent = {}, body = {} } = answer;
    response.writeHead(status, { "content-type": "application/x-amz-json-1.0", ...sent });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const server: Server = tls === undefined ? createServer(listener) : createTlsServer(tls, listener);
  server.keepAliveTimeout = IDLE_CONNECTION_MS;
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
    asked: () => requests.map(({ operation }) => operation),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
