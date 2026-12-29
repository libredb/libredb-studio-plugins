/**
 * A server on 127.0.0.1 that speaks the server's side of the protocol over a small store of nodes, or as a test scripts
 * it, and records what it was sent: every byte, every sign-in and every request by its name.
 */
import { createHash } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { type Asked, Nodes, readAsked, Wire } from "./nodes";

export interface Sent extends Asked {
  readonly xid: number;
  /** Its type and its record as they came. */
  readonly bytes: Buffer;
  readonly socket: Socket;
}

/** What a script answers a request with: bytes as they are, nothing where it stays silent, or `usual`. */
export type Scripted = Buffer | "usual" | "silent" | "close";

export interface Script {
  readonly nodes?: Nodes;
  /** The first frame of the server, or null for none. */
  readonly greeting?: Buffer | null;
  /** The timeout it grants. */
  readonly timeoutMs?: number;
  readonly tls?: { readonly cert: string; readonly key: string; readonly ca?: string };
  /** The answer to srvr, or null for silence. */
  readonly state?: string | null;
  /** Ends a connection in the place of a greeting. */
  readonly closesUnanswered?: boolean;
  /** The sign-ins of SASL by user. */
  readonly sasl?: Readonly<Record<string, string>>;
  readonly answers?: (sent: Sent) => Scripted | Promise<Scripted>;
}

export interface ScriptedServer {
  readonly port: number;
  readonly nodes: Nodes;
  /** The connections that were made, those for a word aside, and the open ones among them. */
  readonly connections: number;
  readonly open: number;
  /** Every connection, those for a word included. */
  readonly dialled: number;
  /** Everything received. */
  received(): Buffer;
  readonly requests: readonly Sent[];
  /** The names of the requests, without the ones of the session. */
  names(): readonly string[];
  /** Writes to every connection. */
  send(bytes: Buffer): void;
  /** Ends every connection. */
  drop(): void;
  close(): Promise<void>;
}

export const STATE = [
  "Zookeeper version: 3.10.0-9d27023d8673c990d4a39bd42756f621c0695ae8, built on 2026-11-10 17:00 UTC",
  "Latency min/avg/max: 0/1.1818/11",
  "Received: 64",
  "Sent: 63",
  "Connections: 1",
  "Outstanding: 0",
  "Zxid: 0x1f",
  "Mode: standalone",
  "Node count: 5",
  "",
].join("\n");

const SESSION: ReadonlySet<string> = new Set(["auth", "sasl", "ping", "close"]);
const NONCE = "bm9uY2Utb2YtYS10ZXN0";
export const CHALLENGE = `realm="zk-sasl-md5",nonce="${NONCE}",charset=utf-8,algorithm=md5-sess`;

export const greeting = (timeoutMs = 15_000, readOnly = 0): Buffer =>
  new Wire()
    .int(0)
    .int(timeoutMs)
    .long(77)
    .buffer(Buffer.alloc(16, 3))
    .raw(Buffer.from([readOnly]))
    .frame();

export const reply = (xid: number, code: number, record: Buffer = Buffer.alloc(0)): Buffer =>
  new Wire().int(xid).long(9).int(code).raw(record).frame();

const md5 = (...parts: (string | Buffer)[]): Buffer => {
  const hash = createHash("md5");
  for (const part of parts) hash.update(part);
  return hash.digest();
};

/** The proof of the server for a right response, or undefined for a wrong one. */
function proofFor(response: string, users: Readonly<Record<string, string>>): string | undefined {
  const of = (name: string): string => new RegExp(`(?:^|,)${name}="?([^",]*)`).exec(response)?.[1] ?? "";
  const user = of("username");
  const session = md5(md5(`${user}:${of("realm")}:${users[user]}`), `:${NONCE}:${of("cnonce")}`).toString("hex");
  const hash = (method: string): string =>
    md5(
      `${session}:${NONCE}:00000001:${of("cnonce")}:auth:${md5(`${method}:${of("digest-uri")}`).toString("hex")}`,
    ).toString("hex");
  return Object.hasOwn(users, user) && of("response") === hash("AUTHENTICATE") ? `rspauth=${hash("")}` : undefined;
}

export async function zookeeperServer(script: Script = {}): Promise<ScriptedServer> {
  const nodes = script.nodes ?? new Nodes();
  const received: Buffer[] = [];
  const requests: Sent[] = [];
  const sockets = new Set<Socket>();
  let [connections, dialled] = [0, 0];

  function sessionAnswer(sent: Sent): Buffer {
    const { name, xid, data } = sent;
    if (name === "auth") {
      const user = String(data).split(":")[0] ?? "";
      nodes.identities = [...nodes.identities, ["digest", user]];
      return reply(xid, 0);
    }
    if (name !== "sasl") return reply(xid, 0);
    if (script.sasl === undefined) return reply(xid, 0, new Wire().buffer(null).done());
    if (data?.length === 0) return reply(xid, 0, new Wire().string(CHALLENGE).done());
    const proof = proofFor(String(data), script.sasl);
    return proof === undefined
      ? reply(xid, -115, new Wire().buffer(null).done())
      : reply(xid, 0, new Wire().string(proof).done());
  }

  async function answer(sent: Sent): Promise<void> {
    const scripted = (await script.answers?.(sent)) ?? "usual";
    if (sent.socket.destroyed || scripted === "silent") return;
    if (scripted === "close") return void sent.socket.destroy();
    if (scripted !== "usual") return void sent.socket.write(scripted);
    if (SESSION.has(sent.name)) {
      sent.socket.write(sessionAnswer(sent));
      if (sent.name === "close") sent.socket.end();
      return;
    }
    const { code, record } = nodes.answer(sent);
    sent.socket.write(reply(sent.xid, code, record));
  }

  function accept(socket: Socket): void {
    dialled += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let bytes = Buffer.alloc(0);
    let greeted = false;
    // The answers go out in the order of the requests, whatever each waits for.
    let before: Promise<void> = Promise.resolve();
    socket.on("data", (chunk: Buffer) => {
      received.push(chunk);
      bytes = Buffer.concat([bytes, chunk]);
      if (!greeted && bytes.length === 4) {
        if (script.state !== null && bytes.toString() === "srvr") socket.end(script.state ?? STATE);
        return;
      }
      while (bytes.length >= 4 && bytes.length >= 4 + bytes.readInt32BE()) {
        const frame = bytes.subarray(4, 4 + bytes.readInt32BE());
        bytes = bytes.subarray(4 + frame.length);
        if (!greeted) {
          greeted = true;
          connections += 1;
          if (script.closesUnanswered === true) return void socket.end();
          if (script.greeting !== null) socket.write(script.greeting ?? greeting(script.timeoutMs));
          continue;
        }
        const sent = {
          ...readAsked(frame.readInt32BE(4), frame.subarray(8)),
          xid: frame.readInt32BE(),
          bytes: frame.subarray(4),
          socket,
        };
        requests.push(sent);
        before = before.then(() => answer(sent));
      }
    });
  }

  const { tls } = script;
  const server: Server =
    tls === undefined
      ? createServer(accept)
      : createTlsServer(
          {
            cert: tls.cert,
            key: tls.key,
            ...(tls.ca === undefined ? {} : { ca: tls.ca, requestCert: true, rejectUnauthorized: true }),
          },
          accept,
        );
  server.on("tlsClientError", () => undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server has no port");
  return {
    port: address.port,
    nodes,
    get connections() {
      return connections;
    },
    get dialled() {
      return dialled;
    },
    get open() {
      return sockets.size;
    },
    received: () => Buffer.concat(received),
    requests,
    names: () => requests.map(({ name }) => name).filter((name) => !SESSION.has(name)),
    send: (bytes) => {
      for (const socket of sockets) socket.write(bytes);
    },
    drop: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
