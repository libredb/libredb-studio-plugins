/**
 * An in-process HTTP server in DynamoDB's place. It answers what a test hands it for an operation, records every
 * request it received, refuses one whose signature is not the credentials' own, and answers an operation it was
 * handed nothing for as a real server answers one it does not have.
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { signatureV4 } from "../../src/sigv4";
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

/** Whether the request carries the signature of the fixture's credentials over what it sent. */
function signed(incoming: IncomingMessage, body: string): boolean {
  const authorization = incoming.headers.authorization ?? "";
  const read = /^AWS4-HMAC-SHA256 Credential=[^/]+\/\d{8}\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+),/.exec(
    authorization,
  );
  if (read === null) return false;
  const [, region = "", service = "", names = ""] = read;
  const headers = Object.fromEntries(names.split(";").map((name) => [name, String(incoming.headers[name])]));
  const request = {
    method: incoming.method ?? "",
    canonicalUri: incoming.url ?? "",
    canonicalQuery: "",
    headers,
    payloadHash: createHash("sha256").update(body, "utf8").digest("hex"),
  };
  const keys = { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY };
  const scope = { region, service, amzDate: String(incoming.headers["x-amz-date"]) };
  return authorization === signatureV4(request, keys, scope);
}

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
