/**
 * An in-process RESP peer on loopback, for the tests that run the real ioredis from the workspace install: it reads
 * each command a client sends (RESP arrays of bulk strings, the only form ioredis writes), records it, and answers what
 * the test's handler answers, in order.
 *
 * A reply is written in RESP2: `{ status }` a simple string, `{ error }` an error line, `{ integer }` an integer, a
 * string a bulk string, `null` a nil bulk, an array an array. The handler may answer a promise, which holds that reply
 * and every later one on the connection until it settles, as a server busy with one command does: a test releases it
 * when it has asserted what it needs while the command waits.
 *
 * `{ raw }` writes bytes as they stand, each chunk once the socket took the one before, so a large reply is made and
 * sent no faster than it is read (`RespPeer.written` counts it), and a peer can stop or leave in the middle of one.
 *
 * What ioredis 6.2.0 sends on its own while connecting under RESP2 is answered here unless the handler answers it
 * first: `AUTH` and `SELECT` OK, `CLIENT` (SETINFO) OK, `INFO` a server section with no `loading` field, so the ready
 * check passes, and `READONLY` OK.
 */
import { createServer, type Server, type Socket } from "node:net";

export type RespReply =
  | { readonly status: string }
  | { readonly error: string }
  | { readonly integer: number }
  | { readonly raw: Iterable<string | Buffer> | AsyncIterable<string | Buffer> }
  | string
  | null
  | readonly RespReply[];

/**
 * Answers one command, its words as sent and the connection it came on; undefined leaves it to the peer's own answer.
 */
export type RespHandler = (words: readonly string[], socket: Socket) => RespReply | Promise<RespReply> | undefined;

/** The answer to what ioredis sends while connecting, when the handler leaves it. */
function connectingReply(words: readonly string[]): RespReply {
  const command = words[0]?.toUpperCase();
  if (command === "INFO") return "# Server\r\nredis_version:8.10.2\r\n";
  if (command === "AUTH" || command === "SELECT" || command === "CLIENT" || command === "READONLY") {
    return { status: "OK" };
  }
  return { error: `ERR unknown command '${words[0] ?? ""}'` };
}

function isReplyList(reply: RespReply): reply is readonly RespReply[] {
  return Array.isArray(reply);
}

function encode(reply: RespReply): string {
  if (reply === null) return "$-1\r\n";
  if (typeof reply === "string") return `$${Buffer.byteLength(reply)}\r\n${reply}\r\n`;
  if (isReplyList(reply)) return `*${reply.length}\r\n${reply.map(encode).join("")}`;
  if ("status" in reply) return `+${reply.status}\r\n`;
  if ("error" in reply) return `-${reply.error}\r\n`;
  if ("raw" in reply) throw new Error("bytes as they stand are a whole reply, never a part of one");
  return `:${reply.integer}\r\n`;
}

/**
 * The commands complete at the head of `buffer`, and the bytes after them. A command is an array of bulk strings;
 * anything else is a fault of the test's client, and throws.
 */
function readCommands(buffer: Buffer): { readonly commands: string[][]; readonly rest: Buffer } {
  const commands: string[][] = [];
  let at = 0;
  for (;;) {
    const parsed = readCommand(buffer, at);
    if (parsed === undefined) return { commands, rest: buffer.subarray(at) };
    commands.push(parsed.words);
    at = parsed.next;
  }
}

function readLine(buffer: Buffer, at: number): { readonly line: string; readonly next: number } | undefined {
  const end = buffer.indexOf("\r\n", at);
  return end === -1 ? undefined : { line: buffer.toString("utf8", at, end), next: end + 2 };
}

function readCommand(buffer: Buffer, start: number): { readonly words: string[]; readonly next: number } | undefined {
  const header = readLine(buffer, start);
  if (header === undefined) return undefined;
  if (!header.line.startsWith("*")) throw new Error(`the peer reads RESP arrays only, got ${header.line}`);
  const count = Number(header.line.slice(1));
  const words: string[] = [];
  let at = header.next;
  for (let index = 0; index < count; index += 1) {
    const length = readLine(buffer, at);
    if (length === undefined) return undefined;
    if (!length.line.startsWith("$")) throw new Error(`the peer reads bulk strings only, got ${length.line}`);
    const size = Number(length.line.slice(1));
    if (buffer.length < length.next + size + 2) return undefined;
    words.push(buffer.toString("utf8", length.next, length.next + size));
    at = length.next + size + 2;
  }
  return { words, next: at };
}

/** Writes each of `chunks` once the socket took the one before, until it is gone, and counts them with `count`. */
async function writeRaw(
  socket: Socket,
  chunks: Iterable<string | Buffer> | AsyncIterable<string | Buffer>,
  count: (bytes: number) => void,
): Promise<void> {
  for await (const chunk of chunks) {
    if (socket.destroyed) return;
    count(Buffer.byteLength(chunk));
    if (socket.write(chunk)) continue;
    await new Promise<void>((resolve) => {
      const go = (): void => {
        socket.off("drain", go);
        socket.off("close", go);
        resolve();
      };
      socket.on("drain", go);
      socket.on("close", go);
    });
  }
}

/** A running peer: its port, every command it read in order, and its close. */
export class RespPeer {
  private constructor(
    private readonly server: Server,
    readonly port: number,
    readonly commands: readonly string[][],
    private readonly sockets: Set<Socket>,
    private readonly counts: { readonly written: number; readonly connections: number },
  ) {}

  /** How many bytes of `{ raw }` replies the sockets took. */
  get written(): number {
    return this.counts.written;
  }

  /** How many connections were made in all. */
  get connections(): number {
    return this.counts.connections;
  }

  /** How many connections are open. */
  get open(): number {
    return this.sockets.size;
  }

  /** Starts a peer on an ephemeral loopback port answering through `handler`. */
  static async start(handler: RespHandler): Promise<RespPeer> {
    const commands: string[][] = [];
    const sockets = new Set<Socket>();
    const counts = { written: 0, connections: 0 };
    const server = createServer((socket) => {
      sockets.add(socket);
      counts.connections += 1;
      socket.on("close", () => sockets.delete(socket));
      let pending: Buffer = Buffer.alloc(0);
      let answered: Promise<void> = Promise.resolve();
      socket.on("data", (chunk: Buffer) => {
        const read = readCommands(Buffer.concat([pending, chunk]));
        pending = read.rest;
        for (const words of read.commands) {
          commands.push(words);
          const reply = handler(words, socket) ?? connectingReply(words);
          answered = answered.then(async () => {
            const settled = await reply;
            if (settled !== null && typeof settled === "object" && "raw" in settled) {
              await writeRaw(socket, settled.raw, (bytes) => {
                counts.written += bytes;
              });
            } else if (!socket.destroyed) {
              socket.write(encode(settled));
            }
          });
        }
      });
      socket.on("error", () => socket.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the peer has no TCP address");
    return new RespPeer(server, address.port, commands, sockets, counts);
  }

  /** The commands read whose first word is `command`, case-insensitively. */
  sent(command: string): string[][] {
    return this.commands.filter((words) => words[0]?.toUpperCase() === command.toUpperCase());
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
