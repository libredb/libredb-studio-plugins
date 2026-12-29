/**
 * A small server on 127.0.0.1 that answers as AWS's documents and the source of AWS's JDBC driver say Amazon Redshift
 * does. It is NOT Redshift: a test against it measures what the package does, and says nothing about Redshift.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { int32, message } from "../../src/wire";
import { PASSWORD, USER } from "./endpoint";
import {
  BOUND,
  type Col,
  columns,
  complete,
  EMPTY,
  failure,
  key,
  NO_COLUMNS,
  parameter,
  PARSED,
  ready,
  row,
  SUSPENDED,
  wants,
} from "./messages";

export const VERSION =
  "PostgreSQL 8.0.2 on i686-pc-linux-gnu, compiled by GCC gcc (GCC) 3.4.2 20041017 (Red Hat 3.4.2-6.fc3), Redshift 1.0.12103";
export const DATABASE = "dev";
/** What the server reports as one of its parameters, and no answer may show. */
export const DRIVER_TOKEN = "a-secret-the-server-reports";

/** What the server answers to one statement. */
export interface Reply {
  readonly columns?: readonly Col[];
  readonly rows?: Iterable<readonly (string | null)[]>;
  readonly tag?: string;
  /** Sent before the rows. */
  readonly before?: readonly Buffer[];
  readonly error?: Buffer;
  /** The statement runs until it is stopped, behind its rows. */
  readonly hangs?: boolean;
  /** Settles when the statement may go on behind its rows. */
  readonly until?: Promise<void>;
  /** The bytes that are sent in place of an answer, each on its own; the connection is closed behind them where told. */
  readonly raw?: readonly Buffer[];
  readonly closes?: boolean;
}

export interface Sent {
  readonly pid: number;
  readonly sql: string;
  readonly values: readonly string[];
  readonly limit: number;
}

export type Auth = "nothing" | "password" | "md5" | "digest" | readonly Buffer[];

export interface FakeOptions {
  readonly auth?: Auth;
  /** The certificate of a server that speaks TLS. */
  readonly tls?: { readonly cert: string; readonly key: string };
  /** What is sent behind a request for TLS in place of the answer to it. */
  readonly toTls?: Buffer;
  /** What is sent in place of the answer to the first message. */
  readonly greeting?: readonly Buffer[];
  /** The version the server gives itself at the sign-in. */
  readonly version?: string;
  answer?(sql: string, sent: Sent): Reply | undefined;
  /** The ways to stop a statement that do nothing. */
  readonly ignores?: readonly ("request" | "CANCEL" | "terminate")[];
  /** Whether the row limit of Execute does nothing. */
  readonly ignoresLimit?: boolean;
  /** Whether nothing says that the server is ready again. */
  readonly ignoresSync?: boolean;
  /** How long a request to cancel is held before its connection is closed. */
  readonly cancelTakesMs?: number;
}

export interface FakeServer {
  readonly port: number;
  readonly startups: Record<string, string>[];
  readonly sent: Sent[];
  /** The statements, without the question which database the connection is in. */
  readonly statements: () => string[];
  /** The answers to a request for the password: the letter, and whether it was right. */
  readonly answers: { readonly letter: string; readonly right: boolean }[];
  /** The answers to a request for a digest, as they came. */
  readonly digests: Buffer[];
  readonly requests: { readonly pid: number; readonly secret: number }[];
  readonly tlsRequests: { count: number };
  readonly connections: { made: number; open: number };
  /** Bytes that came where none of the protocol's first messages was read. */
  readonly strange: Buffer[];
  /** Ends every connection from the server's side. */
  drop(): void;
  stop(): Promise<void>;
}

interface Client {
  readonly pid: number;
  readonly secret: number;
  readonly socket: () => Socket;
  /** Stops the statement that hangs. */
  halt: (() => void) | undefined;
  runs: boolean;
}

const hash = (algorithm: string, ...parts: readonly (string | Buffer)[]): Buffer => {
  const made = createHash(algorithm);
  for (const part of parts) made.update(part);
  return made.digest();
};

const CANCELLED = failure("57014", "Query (168) cancelled on user's request");
const WHERE = "SELECT current_database()";

export async function fakeRedshift(options: FakeOptions = {}): Promise<FakeServer> {
  const { ignores = [] } = options;
  const clients = new Map<number, Client>();
  const sockets = new Set<Socket>();
  const told: Omit<FakeServer, "port" | "drop" | "stop"> = {
    startups: [],
    sent: [],
    statements: () => told.sent.map(({ sql }) => sql).filter((sql) => sql !== WHERE),
    answers: [],
    digests: [],
    requests: [],
    tlsRequests: { count: 0 },
    connections: { made: 0, open: 0 },
    strange: [],
  };
  let nextPid = 1_000;

  const serve = (raw: Socket): void => {
    // Read for each connection, so that a test can change its mind.
    const { auth = "nothing" } = options;
    told.connections.made += 1;
    told.connections.open += 1;
    sockets.add(raw);
    raw.on("close", () => {
      told.connections.open -= 1;
      sockets.delete(raw);
    });
    nextPid += 1;
    let socket = raw;
    const client: Client = { pid: nextPid, secret: 7 + nextPid, socket: () => socket, halt: undefined, runs: false };
    let held: Buffer = Buffer.alloc(0);
    let started = false;
    let status = "I";
    let failed = false;
    let sql = "";
    let values: string[] = [];
    let described = false;
    let work: Promise<void> = Promise.resolve();
    const salt = randomBytes(16);
    const nonce = randomBytes(16);

    const write = (bytes: Buffer): Promise<void> => {
      if (socket.destroyed) return Promise.resolve();
      if (socket.write(bytes)) return Promise.resolve();
      return new Promise((resolve) => {
        const done = (): void => {
          socket.off("drain", done);
          socket.off("close", done);
          resolve();
        };
        socket.on("drain", done);
        socket.on("close", done);
      });
    };
    const each = async (chunks: readonly Buffer[]): Promise<void> => {
      for (const chunk of chunks) {
        // oxlint-disable-next-line no-await-in-loop -- each of them is a chunk of its own.
        await new Promise<void>((resolve) => socket.write(chunk, () => setTimeout(resolve, 1)));
      }
    };
    const welcome = (): Promise<void> => {
      clients.set(client.pid, client);
      return write(
        Buffer.concat([
          wants(0),
          parameter("server_version", options.version ?? "8.0.2"),
          parameter("driver_token", DRIVER_TOKEN),
          key(client.pid, client.secret),
          ready("I"),
        ]),
      );
    };
    const hung = (): Promise<void> =>
      new Promise((resolve) => {
        client.halt = resolve;
        socket.once("close", () => resolve());
      });

    const replyTo = (sent: Sent): Reply => {
      const { sql: text } = sent;
      if (text === WHERE) return { columns: [["current_database"]], rows: [[DATABASE]], tag: "SELECT" };
      const own = options.answer?.(text, sent);
      if (own !== undefined) return own;
      if (/^BEGIN/i.test(text)) return { tag: "BEGIN" };
      if (/^(?:COMMIT|ROLLBACK)/i.test(text)) return { tag: /^\w+/.exec(text)?.[0].toUpperCase() ?? "" };
      if (/^(?:CANCEL (\d+)|SELECT pg_terminate_backend)/i.test(text)) return stop(text);
      if (/^SELECT|^WITH|^SHOW/i.test(text)) return { columns: [["one", 23]], rows: [["1"]], tag: "SELECT" };
      return { tag: /^\w+/.exec(text)?.[0].toUpperCase() ?? "" };
    };

    const stop = (text: string): Reply => {
      const target = clients.get(Number(/\d+/.exec(text)?.[0]));
      const way = text.startsWith("CANCEL") ? "CANCEL" : "terminate";
      if (!ignores.includes(way)) {
        if (way === "CANCEL" && target !== undefined) halt(target);
        else target?.socket().destroy();
      }
      return { tag: way };
    };

    const execute = async (limit: number): Promise<void> => {
      const sent: Sent = { pid: client.pid, sql, values, limit };
      told.sent.push(sent);
      const { sql: text } = sent;
      const reply = replyTo(sent);
      if (reply.raw !== undefined) {
        await each(reply.raw);
        if (reply.closes === true) socket.destroy();
        failed = true;
        return;
      }
      for (const bytes of reply.before ?? []) void write(bytes);
      if (described) void write(reply.columns === undefined ? NO_COLUMNS : columns(reply.columns));
      let count = 0;
      let isAll = true;
      for (const cells of reply.rows ?? []) {
        if (limit > 0 && count === limit && options.ignoresLimit !== true) {
          isAll = false;
          break;
        }
        count += 1;
        // oxlint-disable-next-line no-await-in-loop -- the client reads at its own pace.
        await write(row(cells));
        if (client.halt !== undefined || socket.destroyed) break;
        // oxlint-disable-next-line no-await-in-loop -- so that a request to stop is heard between two rows.
        if (count % 1_000 === 0) await new Promise((resolve) => setImmediate(resolve));
      }
      await reply.until;
      let { error } = reply;
      if (reply.hangs === true && isAll && client.halt === undefined) await hung();
      if (client.halt !== undefined) error = CANCELLED;
      client.halt = undefined;
      if (error !== undefined) {
        failed = true;
        if (status === "T") status = "E";
        void write(error);
        return;
      }
      if (/^BEGIN/i.test(text)) status = "T";
      if (/^(?:COMMIT|ROLLBACK|END)/i.test(text)) status = "I";
      if (text.trim() === "") return void write(EMPTY);
      void write(isAll ? complete(reply.tag ?? "SELECT") : SUSPENDED);
      if (reply.closes === true) socket.destroy();
    };

    const take = async (letter: string, body: Buffer): Promise<void> => {
      if (letter === "X") return void socket.end();
      if (letter === "p" || letter === "d") {
        const right = isRight(letter, body, auth, salt, nonce);
        told.answers.push({ letter, right });
        if (letter === "d") told.digests.push(body);
        if (right) return welcome();
        await write(failure("28000", `password authentication failed for user "${USER}"`, { S: "FATAL" }));
        return void socket.end();
      }
      if (letter === "S") {
        failed = false;
        return options.ignoresSync === true ? undefined : write(ready(status));
      }
      if (failed) return;
      if (letter === "P") {
        const end = body.indexOf(0, 1);
        sql = body.subarray(1, end).toString();
        if (status === "E" && !/^ROLLBACK/i.test(sql)) {
          failed = true;
          return write(
            failure("25P02", "current transaction is aborted, commands ignored until end of transaction block"),
          );
        }
        described = false;
        return write(PARSED);
      }
      if (letter === "B") {
        values = [];
        let at = 6;
        for (let left = body.readInt16BE(4); left > 0; left -= 1) {
          const size = body.readInt32BE(at);
          values.push(body.subarray(at + 4, at + 4 + size).toString());
          at += 4 + size;
        }
        return write(BOUND);
      }
      if (letter === "D") described = true;
      if (letter === "E") {
        client.runs = true;
        await execute(body.readInt32BE(1));
        client.runs = false;
      }
    };

    /** Reads one of the messages that have no letter. Answers whether the rest is to be read. */
    const first = (packet: Buffer): boolean => {
      const code = packet.readInt32BE(4);
      if (code === 80_877_103) {
        told.tlsRequests.count += 1;
        if (options.toTls !== undefined) return socket.write(options.toTls);
        if (options.tls === undefined) return socket.write("N");
        const { tls } = options;
        raw.removeAllListeners("data");
        raw.write("S", () => {
          socket = new TLSSocket(raw, { isServer: true, ...tls });
          socket.on("error", () => {});
          socket.on("data", read);
        });
        return false;
      }
      if (code === 80_877_102) {
        const [pid, secret] = [packet.readInt32BE(8), packet.readInt32BE(12)];
        told.requests.push({ pid, secret });
        const target = clients.get(pid);
        setTimeout(() => {
          if (target?.secret === secret && !ignores.includes("request")) halt(target);
          socket.end();
        }, options.cancelTakesMs ?? 0);
        return false;
      }
      const words = packet.subarray(8).toString().split("\0");
      const sent: Record<string, string> = {};
      for (let at = 0; words[at] !== ""; at += 2) sent[words[at] as string] = words[at + 1] as string;
      told.startups.push(sent);
      started = true;
      work = work.then(() => {
        if (options.greeting !== undefined) return each(options.greeting);
        if (auth === "nothing") return welcome();
        if (auth === "password") return write(wants(3));
        if (auth === "md5") return write(wants(5, salt.subarray(0, 4)));
        if (auth === "digest") return write(wants(13, int32(0), int32(16), salt, int32(16), nonce));
        return each(auth);
      });
      return true;
    };

    const read = (chunk: Buffer): void => {
      held = Buffer.concat([held, chunk]);
      for (;;) {
        if (!started) {
          if (held.length < 8) return;
          const length = held.readInt32BE(0);
          if (length < 8 || length > 10_000) return void told.strange.push(held);
          if (held.length < length) return;
          const packet = held.subarray(0, length);
          held = held.subarray(length);
          if (!first(packet)) return;
          continue;
        }
        if (held.length < 5 || held.length < 1 + held.readInt32BE(1)) return;
        const letter = String.fromCharCode(held[0] as number);
        const body = held.subarray(5, 1 + held.readInt32BE(1));
        held = held.subarray(5 + body.length);
        work = work.then(() => take(letter, body));
      }
    };
    raw.on("error", () => {});
    raw.on("data", read);
  };

  const server = createServer(serve);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const drop = (): void => {
    for (const socket of sockets) socket.destroy();
  };
  return {
    ...told,
    port: (server.address() as { port: number }).port,
    drop,
    async stop() {
      drop();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Stands for a request that came while rows were being sent. */
const HALTED = (): void => {};

/** Stops the statement that runs on `client`, and no other. */
function halt(client: Client): void {
  if (!client.runs) return;
  if (client.halt === undefined) client.halt = HALTED;
  else client.halt();
}

function isRight(letter: string, body: Buffer, auth: Auth, salt: Buffer, nonce: Buffer): boolean {
  if (letter === "d") {
    const digest = body.subarray(4, 4 + body.readInt32BE(0));
    const client = body.subarray(8 + digest.length);
    return hash("sha256", hash("sha256", PASSWORD, salt), nonce, client).equals(digest);
  }
  if (auth !== "md5") return body.toString() === `${PASSWORD}\0`;
  const stored = hash("md5", PASSWORD, USER).toString("hex");
  return body.toString() === `md5${hash("md5", stored, salt.subarray(0, 4)).toString("hex")}\0`;
}

/** Waits until `holds`, for what the package does behind an answer. */
export async function until(holds: () => boolean, ms = 3_000): Promise<void> {
  const end = performance.now() + ms;
  while (!holds()) {
    if (performance.now() > end) throw new Error("it did not come to hold in time");
    // oxlint-disable-next-line no-await-in-loop -- it looks again after a while.
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A message whose stated length is `length`, with nothing behind it. */
export const headOf = (letter: string, length: number): Buffer => {
  const bytes = Buffer.concat([Buffer.from(letter), Buffer.alloc(4)]);
  bytes.writeUInt32BE(length, 1);
  return bytes;
};
