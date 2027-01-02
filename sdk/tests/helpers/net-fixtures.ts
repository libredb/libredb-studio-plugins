/**
 * Local listeners for the net entry's tests.
 *
 * Every listener binds 127.0.0.1 on a port the system picks (`httpsListener` another address where it is given one),
 * counts the connections it accepts and the ones still open, records every request that reaches its handler, and is
 * closed by closeAll(). So "nothing was sent" and "the socket was closed" are measured on the server side, not assumed
 * from the client's side. Each listener also hands out a promise per closed connection, so a test waits on the close it
 * expects rather than on a timer.
 */
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, createServer as createTcpServer, type Server as NetServer, type Socket } from "node:net";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import type { TlsPair } from "./tls-material";

export interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
  /** The TLS server name the client sent, false when it sent none; absent over plaintext. */
  readonly servername?: string | false;
}

export interface Listener {
  readonly port: number;
  /** Every request that reached the handler, in order. */
  readonly seen: Seen[];
  /** TCP connections accepted so far. */
  accepted(): number;
  /** Connections accepted and not yet closed. */
  open(): number;
  /** Resolves when the next connection this listener accepted, or the one already open, closes. */
  nextClose(): Promise<void>;
  close(): Promise<void>;
}

export type Handler = (request: IncomingMessage, response: ServerResponse, body: string) => void;

const closers: Array<() => Promise<void>> = [];

function observe(server: NetServer, seen: Seen[], address = "127.0.0.1"): Promise<Listener> {
  let accepted = 0;
  const sockets = new Set<Socket>();
  const waiting: Array<() => void> = [];
  server.on("connection", (socket: Socket) => {
    accepted += 1;
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      for (const done of waiting.splice(0)) done();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, address, () => {
      let closed = false;
      const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((done) => server.close(() => done()));
      };
      closers.push(close);
      resolve({
        port: (server.address() as AddressInfo).port,
        seen,
        accepted: () => accepted,
        open: () => sockets.size,
        nextClose: () => new Promise<void>((done) => waiting.push(done)),
        close,
      });
    });
  });
}

function recording(handler: Handler, seen: Seen[]) {
  return (request: IncomingMessage, response: ServerResponse): void => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const socket = request.socket as Partial<TLSSocket>;
      seen.push({
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body,
        ...(socket.encrypted === true ? { servername: socket.servername ?? false } : {}),
      });
      handler(request, response, body);
    });
  };
}

/**
 * A plaintext HTTP listener that hands each request, read whole, to `handler`. `keepAliveTimeoutMs` is how long the
 * server keeps an idle socket open itself, Node's own default when absent.
 */
export function httpListener(handler: Handler, keepAliveTimeoutMs?: number): Promise<Listener> {
  const seen: Seen[] = [];
  const server = createHttpServer(recording(handler, seen));
  if (keepAliveTimeoutMs !== undefined) server.keepAliveTimeout = keepAliveTimeoutMs;
  return observe(server, seen);
}

/** An HTTPS listener presenting `pair`, on `address` where one is given. */
export function httpsListener(pair: TlsPair, handler: Handler, address?: string): Promise<Listener> {
  const seen: Seen[] = [];
  return observe(createHttpsServer({ cert: pair.cert, key: pair.key }, recording(handler, seen)), seen, address);
}

/** A TCP listener that accepts and never answers: a server that holds every request. */
export function silentListener(): Promise<Listener> {
  return observe(
    createTcpServer(() => {}),
    [],
  );
}

/**
 * Answers `/large` with `size` bytes, as fast as its reader takes them, and any other path with how many of them were
 * written so far, so a reader that asks again until the number stands still knows that the server waits.
 */
export function largeAnswer(size: number): Handler {
  const block = Buffer.alloc(256 * 1024, "x");
  let written = 0;
  return (request, response) => {
    if (request.url !== "/large") {
      response.end(String(written));
      return;
    }
    written = 0;
    response.writeHead(200, { "content-length": String(size) });
    const write = (): void => {
      while (written < size) {
        const part = block.subarray(0, size - written);
        written += part.length;
        if (!response.write(part)) {
          response.once("drain", write);
          return;
        }
      }
      response.end();
    };
    write();
  };
}

/** An answer with `status`, a JSON content type, `headers` and the body `text`. */
export function jsonAnswer(status: number, text: string, headers: Record<string, string> = {}): Handler {
  return (_request, response) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(text);
  };
}

/** The listener every proxy variable names: it records the first line of each connection and closes it. */
export interface ProxyListener extends Listener {
  /** The first line each connection sent, in order: what a client sent through the proxy. */
  readonly requests: string[];
}

export async function proxyListener(): Promise<ProxyListener> {
  const requests: string[] = [];
  const server = createTcpServer((socket) => {
    let head = "";
    let decided = false;
    socket.setEncoding("latin1");
    socket.on("data", (chunk: string) => {
      if (decided) return;
      head += chunk;
      const end = head.indexOf("\r\n");
      if (end === -1 && head.length < 8192) return;
      decided = true;
      requests.push(end === -1 ? head : head.slice(0, end));
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    socket.on("error", () => socket.destroy());
  });
  const listener = await observe(server, []);
  return { ...listener, requests };
}

/** One request a raw listener read: its head as sent, request line and header lines, and its body's bytes. */
export interface RawRequest {
  /** The request line, then each header line, as the client wrote them. */
  readonly lines: readonly string[];
  readonly body: Buffer;
}

/** What a raw listener writes back: the bytes, and whether it then ends the connection or holds it open. */
export interface RawAnswer {
  readonly bytes: Buffer;
  readonly end: boolean;
}

export interface RawListener extends Listener {
  /** Every request read whole, in order. */
  readonly requests: RawRequest[];
}

const HEAD_END = Buffer.from("\r\n\r\n");

/**
 * A TCP listener that reads each request's head and its Content-Length bytes of body as the client wrote them, and
 * writes back the bytes `answer` gives, byte for byte: a response whose header lines repeat a name, mix its case or
 * hold a byte outside ASCII, which node:http's own server would normalise. A connection serves one request.
 */
export async function rawListener(answer: (request: RawRequest) => RawAnswer): Promise<RawListener> {
  const requests: RawRequest[] = [];
  const server = createTcpServer((socket) => {
    let received = Buffer.alloc(0);
    let answered = false;
    socket.on("data", (chunk: Buffer) => {
      if (answered) return;
      received = Buffer.concat([received, chunk]);
      const headEnd = received.indexOf(HEAD_END);
      if (headEnd === -1) return;
      const lines = received.subarray(0, headEnd).toString("latin1").split("\r\n");
      const length = lines
        .slice(1)
        .map((line) => /^content-length:\s*(\d+)$/i.exec(line))
        .find((match) => match !== null);
      const bodyStart = headEnd + HEAD_END.length;
      const bodyLength = length === undefined || length === null ? 0 : Number(length[1]);
      if (received.length < bodyStart + bodyLength) return;
      answered = true;
      const request: RawRequest = { lines, body: received.subarray(bodyStart, bodyStart + bodyLength) };
      requests.push(request);
      const { bytes, end } = answer(request);
      if (end) socket.end(bytes);
      else socket.write(bytes);
    });
    socket.on("error", () => socket.destroy());
  });
  const listener = await observe(server, []);
  return { ...listener, requests };
}

/**
 * A TCP listener that answers a request once its head has arrived and reads nothing after it, holding the connection
 * open: a server that refuses a body it has not read.
 */
export async function earlyListener(answer: () => Buffer): Promise<Listener> {
  const server = createTcpServer((socket) => {
    let head = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      if (head.indexOf(HEAD_END) === -1) return;
      socket.removeAllListeners("data");
      socket.pause();
      socket.write(answer());
    });
    socket.on("error", () => socket.destroy());
  });
  return observe(server, []);
}

/** The paths a trailing listener writes more bytes after, and how many milliseconds after the answer. */
const EXTRA_AFTER_MS: ReadonlyMap<string, number> = new Map([
  ["/then-extra/1", 1],
  ["/then-extra/30", 30],
]);

/**
 * A listener that keeps its connections open and answers a path of `EXTRA_AFTER_MS` with the whole answer `good`, then
 * writes `extra`. Any other request it answers `own` after 60 ms, so an extra write of an earlier request comes before
 * that answer. Over TLS where a pair is given.
 */
export async function trailingListener(extra: Buffer, pair?: TlsPair): Promise<Listener> {
  const answer = (body: string) => `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
  const serve = (socket: Socket): void => {
    const writeAfter = (delay: number, bytes: string | Buffer) =>
      setTimeout(() => {
        if (!socket.destroyed) socket.write(bytes);
      }, delay);
    let head = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      if (head.indexOf(HEAD_END) === -1) return;
      const delay = EXTRA_AFTER_MS.get(head.toString("latin1").split(" ", 2)[1]);
      head = Buffer.alloc(0);
      if (delay === undefined) {
        writeAfter(60, answer("own"));
        return;
      }
      socket.write(answer("good"));
      writeAfter(delay, extra);
    });
    socket.on("error", () => socket.destroy());
  };
  return observe(pair === undefined ? createTcpServer(serve) : createTlsServer(pair, serve), []);
}

/** Closes every listener this process opened. */
export async function closeAll(): Promise<void> {
  await Promise.all(closers.splice(0).map((close) => close()));
}
