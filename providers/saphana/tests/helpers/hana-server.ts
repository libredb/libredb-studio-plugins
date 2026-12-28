/**
 * A server in the test process that speaks SAP HANA's protocol: it checks a sign-in as the real one does, answers what
 * the package itself asks of every connection, and leaves every other request to the test. It records the requests and
 * the sockets.
 */
import { createHash, createHmac, pbkdf2Sync } from "node:crypto";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { PASSWORD } from "./endpoint";
import {
  errorPart,
  fieldList,
  flags,
  ints,
  optionsOf,
  packetOf,
  readRequest,
  type ReceivedRequest,
  table,
  type WireError,
  type WireOption,
  type WirePacket,
  type WirePart,
} from "./wire";

/** What the server does with a request: answers parts, an error or raw bytes, says nothing, or closes the socket. */
export type Reply = readonly WirePart[] | WirePacket | { readonly error: WireError } | Buffer | "hold" | "close";

export interface HanaServerOptions {
  /** The answer to a request the server does not know itself. */
  answer?(request: ReceivedRequest): Reply | undefined | Promise<Reply | undefined>;
  /** Asked first of every request, the ones of the sign-in too; undefined leaves it to the server. */
  intercept?(request: ReceivedRequest): Reply | undefined | Promise<Reply | undefined>;
  readonly tls?: { readonly cert: string; readonly key: string };
  readonly method?: "SCRAMPBKDF2SHA256" | "SCRAMSHA256";
  readonly password?: string;
  /** The options of the connection the server states beside its own. */
  readonly connectOptions?: Readonly<Record<number, WireOption>>;
  /** What is done with the greeting: its 8 bytes where absent. */
  readonly greeting?: "hold" | "close" | Buffer;
  readonly schema?: string;
}

export interface HanaServer {
  readonly port: number;
  readonly requests: ReceivedRequest[];
  readonly connections: { made: number; open: number };
  /** The statements that were run or prepared, without the ones every connection starts with. */
  statements(): string[];
  /** Sends `bytes` on every connection, asked for or not. */
  push(bytes: Buffer): void;
  /** Settles once no connection is open. */
  idle(): Promise<void>;
  stop(): Promise<void>;
}

const SALT = Buffer.alloc(16, 1);
const SERVER_KEY = Buffer.alloc(48, 2);
const ITERATIONS = 15_000;

const hmac = (key: Buffer, ...parts: readonly Buffer[]): Buffer =>
  createHmac("sha256", key).update(Buffer.concat(parts)).digest();
const sha = (bytes: Buffer): Buffer => createHash("sha256").update(bytes).digest();

/** The fields of a list, by the test's own reading. */
function fieldsOf(bytes: Buffer): Buffer[] {
  const fields: Buffer[] = [];
  let at = 2;
  for (let left = bytes.readInt16LE(0); left > 0; left--) {
    const length = bytes[at] as number;
    fields.push(bytes.subarray(at + 1, at + 1 + length));
    at += 1 + length;
  }
  return fields;
}

const partOf = (request: ReceivedRequest, kind: number): Buffer =>
  request.parts.find((part) => part.kind === kind)?.body ?? Buffer.of(0, 0);

/** The two steps of a sign-in on one connection. */
function signIn({ method = "SCRAMPBKDF2SHA256", password = PASSWORD, connectOptions }: HanaServerOptions) {
  let nonce = Buffer.alloc(0);
  const salted =
    method === "SCRAMSHA256" ? hmac(Buffer.from(password), SALT) : pbkdf2Sync(password, SALT, ITERATIONS, 32, "sha256");
  return {
    challenge(request: ReceivedRequest): Reply {
      const offered = fieldsOf(partOf(request, 33));
      const at = offered.findIndex((field) => field.toString() === method);
      nonce = Buffer.from(offered[at + 1] ?? Buffer.alloc(0));
      const count = Buffer.alloc(4);
      count.writeUInt32BE(ITERATIONS);
      const asked = method === "SCRAMSHA256" ? [SALT, SERVER_KEY] : [SALT, SERVER_KEY, count];
      return [{ kind: 33, count: 1, body: fieldList(method, fieldList(...asked)) }];
    },
    connect(request: ReceivedRequest): Reply {
      const key = sha(salted);
      const signature = hmac(sha(key), SALT, SERVER_KEY, nonce);
      const proof = Buffer.from(key.map((byte, index) => byte ^ (signature[index] as number)));
      const given = fieldsOf(partOf(request, 33))[2];
      if (given?.subarray(3).equals(proof) !== true) {
        return { error: { code: 10, message: "authentication failed", sqlState: "28000" } };
      }
      const own = method === "SCRAMSHA256" ? "" : fieldList(hmac(hmac(salted, SALT), nonce, SALT, SERVER_KEY));
      const options = { 1: 203_001, 23: 8, 44: "2.00.089.06.1", 45: "HXE", ...connectOptions };
      return [{ kind: 33, count: 1, body: fieldList(method, own) }, optionsOf(42, options)];
    },
  };
}

const WHO = "SELECT CURRENT_SCHEMA, CURRENT_USER FROM DUMMY";

/** What a connection is asked before its first statement. */
const isOpening = ({ text }: ReceivedRequest): boolean =>
  text === WHO || text.startsWith("SET SCHEMA ") || text === "SET TRANSACTION READ ONLY";

export async function startHanaServer(options: HanaServerOptions = {}): Promise<HanaServer> {
  const requests: ReceivedRequest[] = [];
  const connections = { made: 0, open: 0 };
  const sockets = new Set<Socket>();
  let idle = Promise.withResolvers<void>();

  function own(request: ReceivedRequest, login: ReturnType<typeof signIn>): Reply | undefined {
    if (request.type === 65) return login.challenge(request);
    if (request.type === 66) return login.connect(request);
    if (request.type === 77) return [];
    if (request.text === "SET TRANSACTION READ ONLY") return [flags({ 1: true, 7: true })];
    if (request.text === WHO) return table([[options.schema ?? "ALICE", "ALICE"]]);
    // The end of a transaction, of a cursor and of a prepared statement.
    return [67, 68, 69, 70].includes(request.type) || isOpening(request) ? [] : undefined;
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
      if (connections.open === 0) {
        idle.resolve();
        idle = Promise.withResolvers();
      }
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
    const greeting = await take(() => 14);
    if (greeting === undefined) return;
    if (greeting.toString("hex") !== "ffffffff04140004010000010101") throw new Error("the greeting is another");
    if (options.greeting === "close") return void socket.destroy();
    if (options.greeting !== "hold") socket.write(options.greeting ?? Buffer.from([4, 20, 0, 4, 1, 0, 0, 0]));
    const login = signIn(options);
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one request follows another on a connection.
      const packet = await take(() => (held.length < 32 ? undefined : 32 + held.readUInt32LE(12)));
      if (packet === undefined) return;
      const request = readRequest(Buffer.from(packet), connection);
      requests.push(request);
      const reply =
        // oxlint-disable-next-line no-await-in-loop -- one request follows another on a connection.
        (await options.intercept?.(request)) ?? own(request, login) ?? (await options.answer?.(request));
      if (reply === undefined) throw new Error(`the test answers nothing to ${request.type} ${request.text}`);
      if (reply === "close") return void socket.destroy();
      if (reply === "hold") continue;
      socket.write(packetFor(reply));
    }
  }

  const listener = (socket: Socket): void => void serveSocket(socket);
  const server = options.tls === undefined ? createServer(listener) : createTlsServer(options.tls, listener);
  server.on("tlsClientError", () => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    connections,
    statements: () => requests.filter((each) => each.text !== "" && !isOpening(each)).map(({ text }) => text),
    push(bytes) {
      for (const socket of sockets) socket.write(bytes);
    },
    idle: () => (connections.open === 0 ? Promise.resolve() : idle.promise),
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function packetFor(reply: Exclude<Reply, "hold" | "close">): Buffer {
  if (Buffer.isBuffer(reply)) return reply;
  if ("error" in reply) return packetOf({ failed: true, parts: [errorPart(reply.error)] });
  return packetOf("parts" in reply ? reply : { parts: reply });
}

/** The number of rows a fetch asked for. */
export const fetchSizeOf = (request: ReceivedRequest): number => partOf(request, 45).readInt32LE(0);

/** What a request for a piece of a large object asks: its locator, where it starts and its length. */
export function pieceOf(request: ReceivedRequest): { locator: number; offset: number; length: number } {
  const body = partOf(request, 17);
  return {
    locator: Number(body.readBigInt64LE(0)),
    offset: Number(body.readBigInt64LE(8)),
    length: body.readInt32LE(16),
  };
}

/** The answer to such a request. */
export function pieceAnswer(piece: Buffer): readonly WirePart[] {
  const body = Buffer.concat([Buffer.alloc(8), Buffer.of(2), ints(piece.length), Buffer.alloc(3), piece]);
  return [{ kind: 18, count: 1, body }];
}
