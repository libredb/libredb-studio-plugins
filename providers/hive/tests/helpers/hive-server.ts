/**
 * A server in the test process that speaks HiveServer2's Thrift service over SASL PLAIN, NOSASL or HTTP and answers
 * each call as the test says. It records the calls, the sockets and the logins it was sent.
 */
import { createServer as createHttpServer, type IncomingHttpHeaders, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { type Plain, readCall, type WireField, wireMessage } from "./wire";

export interface ReceivedCall {
  readonly name: string;
  readonly request: { readonly [id: string]: Plain };
  /** Which of the server's connections it came on, counted from 1; 0 over HTTP. */
  readonly connection: number;
}

/** What the server does with a call: answers a struct or raw bytes, says nothing, or closes the connection. */
export type Reply = readonly WireField[] | Buffer | "hold" | "close";

export interface HiveServerOptions {
  readonly mode?: "sasl" | "nosasl" | "http";
  readonly tls?: { readonly cert: string; readonly key: string; readonly ca?: string };
  answer(call: ReceivedCall): Reply | Promise<Reply>;
  /** The SASL answer to a login: PLAIN's success where absent. */
  login?(user: string, password: string): Buffer | "hold" | "close";
  /** Whether a connection whose first byte starts no SASL message is closed, as a real server closes it. */
  readonly closesOnOtherProtocol?: boolean;
  /** The HTTP answer that stands in for a call's. */
  http?(headers: IncomingHttpHeaders, url: string): HttpReply | undefined;
}

export interface HttpReply {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Buffer;
}

export function saslAnswer(status: number, words = ""): Buffer {
  const body = Buffer.from(words);
  const head = Buffer.alloc(5);
  head.writeUInt8(status, 0);
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

export interface HiveServer {
  readonly port: number;
  readonly calls: ReceivedCall[];
  readonly logins: { readonly user: string; readonly password: string }[];
  /** Every request's headers over HTTP. */
  readonly headers: IncomingHttpHeaders[];
  /** How many connections were made, and how many are open. */
  readonly connections: { made: number; open: number };
  /** The names of the calls, in their order. */
  names(): string[];
  stop(): Promise<void>;
}

export async function startHiveServer(options: HiveServerOptions): Promise<HiveServer> {
  const mode = options.mode ?? "sasl";
  const calls: ReceivedCall[] = [];
  const logins: { user: string; password: string }[] = [];
  const headers: IncomingHttpHeaders[] = [];
  const connections = { made: 0, open: 0 };
  const sockets = new Set<Socket>();

  async function replyTo(
    bytes: Buffer,
    connection: number,
  ): Promise<{ reply: Buffer | "hold" | "close"; read: number }> {
    const call = readCall(bytes);
    if (call === undefined) throw new Error("the call is not whole");
    const received = { name: call.name, request: call.request, connection };
    calls.push(received);
    const reply = await options.answer(received);
    const wire =
      typeof reply === "string" || Buffer.isBuffer(reply)
        ? reply
        : wireMessage(call.name, call.sequence, [[0, { struct: reply }]]);
    return { reply: wire, read: call.bytes };
  }

  async function serveSocket(socket: Socket): Promise<void> {
    connections.made += 1;
    connections.open += 1;
    const connection = connections.made;
    sockets.add(socket);
    let held = Buffer.alloc(0);
    let wake: (() => void) | undefined;
    let ended = false;
    socket.on("data", (chunk: Buffer) => {
      held = Buffer.concat([held, chunk]);
      wake?.();
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      ended = true;
      connections.open -= 1;
      sockets.delete(socket);
      wake?.();
    });
    const take = async (length: () => number | undefined): Promise<Buffer | undefined> => {
      for (;;) {
        const wanted = length();
        if (wanted !== undefined && held.length >= wanted) {
          const taken = held.subarray(0, wanted);
          held = held.subarray(wanted);
          return taken;
        }
        if (ended) return undefined;
        // oxlint-disable-next-line no-await-in-loop -- each turn waits for the client's next bytes.
        await new Promise<void>((resolve) => (wake = resolve));
      }
    };
    const sized = async (head: number): Promise<Buffer | undefined> => {
      const start = await take(() => head);
      if (start === undefined) return undefined;
      const body = await take(() => start.readUInt32BE(head - 4));
      return body === undefined ? undefined : Buffer.concat([start, body]);
    };
    if (mode === "sasl") {
      if (options.closesOnOtherProtocol === true) {
        // Taking none of them waits for the first bytes.
        await take(() => (held.length > 0 ? 0 : undefined));
        if (held[0] !== 1) return void socket.destroy();
      }
      const mechanism = await sized(5);
      const login = await sized(5);
      if (mechanism === undefined || login === undefined) return;
      if (mechanism.toString("latin1", 5) !== "PLAIN") throw new Error("the client asked for another mechanism");
      const [, user = "", password = ""] = login.toString("utf8", 5).split("\0");
      logins.push({ user, password });
      const answer = options.login?.(user, password) ?? saslAnswer(5);
      if (answer === "close") socket.destroy();
      if (typeof answer === "string") return;
      socket.write(answer);
    }
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one call follows another on a connection.
      const message = await (mode === "sasl" ? sized(4) : take(() => readCall(held)?.bytes));
      if (message === undefined) return;
      // oxlint-disable-next-line no-await-in-loop -- one call follows another on a connection.
      const { reply } = await replyTo(mode === "sasl" ? message.subarray(4) : message, connection);
      if (reply === "close") {
        socket.destroy();
        return;
      }
      if (reply === "hold") continue;
      if (mode === "sasl") {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(reply.length);
        socket.write(length);
      }
      socket.write(reply);
    }
  }

  const { tls } = options;
  let server: Server | HttpServer;
  if (mode === "http") {
    const handler: Parameters<typeof createHttpServer>[1] = async (request, response) => {
      headers.push(request.headers);
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const instead = options.http?.(request.headers, request.url ?? "");
      if (instead !== undefined) {
        response.writeHead(instead.status, instead.headers ?? {});
        response.end(instead.body ?? "");
        return;
      }
      const { reply } = await replyTo(Buffer.concat(chunks), 0);
      if (reply === "hold") return;
      if (reply === "close") {
        request.socket.destroy();
        return;
      }
      response.writeHead(200, { "content-type": "application/x-thrift" });
      response.end(reply);
    };
    server = tls === undefined ? createHttpServer(handler) : createHttpsServer(tls, handler);
    server.on("connection", (socket: Socket) => {
      connections.made += 1;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
  } else {
    const handler = (socket: Socket): void => void serveSocket(socket);
    server = tls === undefined ? createServer(handler) : createTlsServer(tls, handler);
    if (tls !== undefined) server.on("tlsClientError", () => {});
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    calls,
    logins,
    headers,
    connections,
    names: () => calls.map(({ name }) => name),
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
