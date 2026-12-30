/**
 * A server that speaks the protocol of thin clients on a port of this machine: it takes the handshake, writes down what
 * it is asked, and answers what the test says, a captured body among it. Its own reader and writer are written here and
 * not taken from the package, so a mistake of the package's codec is not made on both sides.
 */
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer, type TlsOptions } from "node:tls";

export const NODE = "2f99b550-1c18-407b-b575-4de030764bd0";

export type FakeCell = null | number | bigint | string | boolean | Buffer;

export type FakeAnswer =
  /** The body of an answer behind its number and its flags, as it was captured. */
  | { readonly body: Buffer; readonly parts?: readonly Buffer[] }
  | { readonly status: number; readonly message: string }
  /** The answer to a write. */
  | { readonly changed: number; readonly as?: "UPDATED" | "ROWCOUNT" }
  | { readonly columns: readonly string[]; readonly rows: readonly (readonly FakeCell[])[] }
  /** Bytes as they are, in place of a message. */
  | { readonly raw: Buffer }
  | "silence"
  | "close";

export interface Asked {
  readonly sql: string;
  readonly schema: string | undefined;
  readonly partRows: number;
  /** Which connection asks, counted from 1. */
  readonly connection: number;
}

export interface FakeOptions {
  /** What the server says of itself as a connection is opened; null leaves these statements to `answer` as well. */
  readonly version?: string | null;
  readonly answer?: (asked: Asked) => FakeAnswer | undefined | Promise<FakeAnswer | undefined>;
  /** Who may sign in; everybody where it is left out. */
  readonly signIn?: { readonly user: string; readonly password: string };
  /** What the first message is answered with in place of a welcome. */
  readonly greeting?: Buffer | "silence" | "close";
  readonly tls?: TlsOptions;
  readonly onConnection?: (socket: Socket) => void;
  /** Called as the next part of a result is asked for; its answer takes the place of the part. */
  readonly onNext?: (connection: number) => FakeAnswer | undefined | Promise<FakeAnswer | undefined>;
}

export interface FakeIgnite {
  readonly port: number;
  readonly asked: readonly Asked[];
  /** The connections that were made, and those that are open. */
  readonly connections: () => number;
  readonly open: () => number;
  /** Every byte that came, over all connections. */
  readonly received: () => number;
  readonly greetings: readonly Buffer[];
  close(): Promise<void>;
}

const i16 = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeInt16LE(value);
  return bytes;
};
export const i32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value);
  return bytes;
};
export const i64 = (value: bigint | number): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64LE(BigInt(value));
  return bytes;
};
const u8 = (value: number): Buffer => Buffer.from([value]);
export const text = (value: string): Buffer => {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([u8(9), i32(bytes.length), bytes]);
};
/** A UUID with its code: its two halves, each written backwards. */
export const uuid = (value: string): Buffer => {
  const bytes = Buffer.from(value.replaceAll("-", ""), "hex");
  return Buffer.concat([u8(10), bytes.subarray(0, 8).toReversed(), bytes.subarray(8).toReversed()]);
};

/** A value behind the code the server would send it with; a buffer is taken as the bytes of a value already. */
function cell(value: FakeCell): Buffer {
  if (value === null) return u8(101);
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === "string") return text(value);
  if (typeof value === "boolean") return Buffer.from([8, Number(value)]);
  return typeof value === "bigint" ? Buffer.concat([u8(4), i64(value)]) : Buffer.concat([u8(3), i32(value)]);
}

/** A part of a result: its rows and whether another follows. */
export function part(rows: readonly (readonly FakeCell[])[], more: boolean): Buffer {
  return Buffer.concat([i32(rows.length), ...rows.flat().map(cell), u8(Number(more))]);
}

export function head(columns: readonly string[]): Buffer {
  return Buffer.concat([i64(7), i32(columns.length), ...columns.map(text)]);
}

export function framed(body: Buffer): Buffer {
  return Buffer.concat([i32(body.length), body]);
}

export const WELCOME = Buffer.concat([u8(1), u8(12), i32(1), u8(0), uuid(NODE)]);

export function refusedGreeting(version: readonly [number, number, number], message: string, status: number): Buffer {
  return Buffer.concat([u8(0), ...version.map(i16), text(message), i32(status)]);
}

/** What stands behind a statement: no values, any kind of statement, of the flags only the lazy one, no time, names. */
const LAZY = ["00000000", "00", "000000000001", "0000000000000000", "01"].join("");

/** Reads the texts of a request, each behind its code. */
class Request {
  constructor(
    private readonly bytes: Buffer,
    private at: number,
  ) {}

  skip(size: number): this {
    this.at += size;
    return this;
  }

  rest(): string {
    return this.bytes.toString("hex", this.at);
  }

  i32(): number {
    return this.skip(4).bytes.readInt32LE(this.at - 4);
  }

  text(): string | undefined {
    const code = this.bytes[this.at];
    this.at += 1;
    if (code === 101) return undefined;
    const length = this.i32();
    return this.skip(length).bytes.toString("utf8", this.at - length, this.at);
  }
}

const SIGN_IN_REFUSED = "The user name or password is incorrect [userName=";

export async function fakeIgnite(options: FakeOptions = {}): Promise<FakeIgnite> {
  const { version = "2.18.0", answer = () => undefined, signIn, tls, onConnection, onNext } = options;
  const asked: Asked[] = [];
  const greetings: Buffer[] = [];
  const sockets = new Set<Socket>();
  let made = 0;
  let bytes = 0;

  const ofItself = (sql: string): FakeAnswer | undefined => {
    if (version === null) return undefined;
    if (sql.startsWith("SELECT VERSION FROM SYS.NODES"))
      return { columns: ["VERSION"], rows: [[`${version}#20260423-sha1:d49adada`]] };
    if (sql === "SELECT QUERY_ENGINE()") return { columns: ["ENGINE"], rows: [["h2"]] };
    return sql.includes("AuthenticationEnabled") ? { columns: ["VALUE"], rows: [["true"]] } : undefined;
  };

  const serve = (socket: Socket): void => {
    made += 1;
    const connection = made;
    let left = Buffer.alloc(0);
    let greeted = false;
    /** The parts of the result that is being read that were not asked for yet. */
    let following: Buffer[] = [];
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});

    const reply = (id: bigint, given: FakeAnswer, partRows: number): void => {
      if (given === "silence" || socket.destroyed) return;
      if (given === "close") return void socket.destroy();
      if ("raw" in given) return void socket.write(given.raw);
      const done = (body: Buffer): void => void socket.write(framed(Buffer.concat([i64(id), i16(0), body])));
      if ("status" in given) {
        socket.write(framed(Buffer.concat([i64(id), i16(1), i32(given.status), text(given.message)])));
      } else if ("changed" in given) {
        done(Buffer.concat([head([given.as ?? "UPDATED"]), part([[BigInt(given.changed)]], false)]));
      } else if ("body" in given) {
        following = [...(given.parts ?? [])];
        done(given.body);
      } else {
        const { columns, rows } = given;
        const parts: Buffer[] = [];
        for (let at = 0; at === 0 || at < rows.length; at += partRows) {
          parts.push(part(rows.slice(at, at + partRows), at + partRows < rows.length));
        }
        const [first, ...others] = parts;
        following = others;
        done(Buffer.concat([head(columns), first!]));
      }
    };

    const greet = (message: Buffer): void => {
      greeted = true;
      greetings.push(message);
      const { greeting } = options;
      if (greeting === "silence") return;
      if (greeting === "close") return void socket.destroy();
      if (greeting !== undefined) return void socket.write(framed(greeting));
      if (signIn !== undefined) {
        const request = new Request(message, 14);
        const [user, password] = message.length > 14 ? [request.text(), request.text()] : [];
        if (user !== signIn.user || password !== signIn.password) {
          return void socket.write(framed(refusedGreeting([1, 7, 0], `${SIGN_IN_REFUSED}${user}]`, 2_000)));
        }
      }
      socket.write(framed(WELCOME));
    };

    const take = async (message: Buffer): Promise<void> => {
      const operation = message.readInt16LE(0);
      const id = message.readBigInt64LE(2);
      if (operation === 2_005) {
        const given = await onNext?.(connection);
        if (given !== undefined) return reply(id, given, 1);
        const next = following.shift();
        return reply(
          id,
          next === undefined ? { status: 1_011, message: "Failed to find" } : { body: next, parts: following },
          1,
        );
      }
      if (operation !== 2_004) throw new Error(`the package sent the operation ${operation}`);
      const request = new Request(message, 15);
      const schema = request.text();
      const partRows = request.i32();
      const sql = request.skip(4).text() ?? "";
      const rest = request.rest();
      // Without the lazy flag the server holds a whole result in its memory before it sends a row.
      if (rest !== LAZY) throw new Error(`the package asked for a result with ${rest}`);
      const question = { sql, schema, partRows, connection };
      asked.push(question);
      reply(
        id,
        ofItself(sql) ?? (await answer(question)) ?? { status: 1, message: `42000: no answer to ${sql}` },
        partRows,
      );
    };

    onConnection?.(socket);
    socket.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      left = Buffer.concat([left, chunk]);
      while (left.length >= 4 && left.length >= 4 + left.readInt32LE(0)) {
        const end = 4 + left.readInt32LE(0);
        const message = left.subarray(4, end);
        left = left.subarray(end);
        if (greeted) void take(message);
        else greet(message);
      }
    });
  };

  const server: Server = tls === undefined ? createServer(serve) : createTlsServer(tls, serve);
  // A client that refuses the certificate, or shows none, ends the handshake with an error of the server's.
  server.on("tlsClientError", () => {});
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    asked,
    greetings,
    connections: () => made,
    open: () => sockets.size,
    received: () => bytes,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => {
        server.close(resolve);
      });
    },
  };
}
