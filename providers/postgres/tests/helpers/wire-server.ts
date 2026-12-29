/**
 * A server that speaks PostgreSQL's wire protocol as far as a test over the real `pg` driver needs it.
 *
 * It answers each text with the messages the test gives for it and sends them no faster than its client reads, as
 * PostgreSQL does, so a test sees how much of an answer the driver took. It answers for itself what the session sends
 * around a statement: `BEGIN`, `COMMIT` and `ROLLBACK`, the backend's pid, a cancel by that pid or by the protocol's own
 * request, and an empty result to every other text the test gives no answer for.
 */
import { type AddressInfo, createServer, type Socket } from "node:net";
import { TLSSocket } from "node:tls";
import type { Leaf } from "./tls-material";

/** One backend message: its type byte, its length and its body. */
export function message(type: string, ...body: Buffer[]): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(
    body.reduce((bytes, part) => bytes + part.length, 4),
    1,
  );
  return Buffer.concat([head, ...body]);
}

function int(value: number, bytes: 2 | 4): Buffer {
  const buffer = Buffer.alloc(bytes);
  buffer.writeIntBE(value, 0, bytes);
  return buffer;
}

function text(value: string): Buffer {
  return Buffer.from(`${value}\0`);
}

/** RowDescription: each column by its name, its type's oid and the type's modifier, -1 where the column states none. */
export function columns(...fields: readonly (readonly [name: string, oid: number, modifier?: number])[]): Buffer {
  return message(
    "T",
    int(fields.length, 2),
    ...fields.flatMap(([name, oid, modifier = -1]) => [
      text(name),
      Buffer.alloc(6),
      int(oid, 4),
      int(-1, 2),
      int(modifier, 4),
      int(0, 2),
    ]),
  );
}

/** DataRow: each cell's text, or null. */
export function row(...cells: readonly (string | null)[]): Buffer {
  return message(
    "D",
    int(cells.length, 2),
    ...cells.flatMap((cell) => (cell === null ? [int(-1, 4)] : [int(Buffer.byteLength(cell), 4), Buffer.from(cell)])),
  );
}

/** CommandComplete with its tag. */
export function done(tag: string): Buffer {
  return message("C", text(tag));
}

/** The server's request for a sign-in of the kind `code` names, with what it sends beside it. */
export function asksFor(code: number, ...details: Buffer[]): Buffer {
  return message("R", int(code, 4), ...details);
}

/** The fields of an error or a notice: its severity, its SQLSTATE, its words and, of an error, its place in the text. */
function report(severity: string, code: string, words: string, position?: number): Buffer[] {
  const fields = [`S${severity}`, `V${severity}`, `C${code}`, `M${words}`];
  if (position !== undefined) fields.push(`P${position}`);
  return [...fields.map(text), Buffer.alloc(1)];
}

/** ErrorResponse. */
export function failure(code: string, words: string, position?: number): Buffer {
  return message("E", ...report("ERROR", code, words, position));
}

/** NoticeResponse. */
export function notice(words: string): Buffer {
  return message("N", ...report("NOTICE", "00000", words));
}

/** One session, as the answer to a text may read and change it. */
export interface WireSession {
  /** What the server says of the transaction once the text is answered: none, one open, or one that failed. */
  status: "I" | "T" | "E";
  /** Whether a cancel named this session since its text came. */
  cancelled: boolean;
  /** Ends the session as a server that goes away does. */
  drop(): void;
}

/** The messages a text is answered with, each sent once the one before it was taken by the network. */
export type WireAnswer = Iterable<Buffer> | AsyncIterable<Buffer>;

export interface WireServer {
  readonly port: number;
  /** Every text the server was sent, in order. */
  readonly texts: readonly string[];
  /** The bytes of its answers that left it so far. */
  sent(): number;
  /** The sessions it took. */
  sessions(): number;
  close(): Promise<void>;
}

const CANCEL_REQUEST = 80877102;
const SSL_REQUEST = 80877103;

/** The answer to a text the session sends around the caller's own, or undefined for any other. */
function ownAnswer(sql: string, pid: number, session: WireSession): WireAnswer | undefined {
  if (sql === "SELECT pg_backend_pid() as pid") return [columns(["pid", 23]), row(String(pid)), done("SELECT 1")];
  if (/^BEGIN\b/.test(sql)) {
    session.status = "T";
    return [done("BEGIN")];
  }
  if (/^(COMMIT|ROLLBACK)$/.test(sql)) {
    session.status = "I";
    return [done(sql)];
  }
  return undefined;
}

/**
 * A server on 127.0.0.1 that answers `text` with what `answerTo` gives for it, or with an empty result where that is
 * undefined, over TLS with `leaf` where one is given. A session is greeted with what `signIn` gives for its number, from
 * 0 on, or let in where that is undefined.
 */
export async function wireServer(
  answerTo: (text: string, session: WireSession) => WireAnswer | undefined,
  leaf?: Leaf,
  signIn: (session: number) => Buffer | undefined = () => undefined,
): Promise<WireServer> {
  const texts: string[] = [];
  const sockets = new Set<Socket>();
  const sessions = new Map<number, WireSession>();
  let sent = 0;

  /** Sends `bytes`, and settles once the network took them or the client is gone. */
  async function send(socket: Socket, bytes: Buffer): Promise<void> {
    sent += bytes.length;
    if (socket.destroyed || socket.write(bytes)) return;
    await new Promise<void>((resolve) => {
      const go = () => {
        socket.off("drain", go);
        socket.off("close", go);
        resolve();
      };
      socket.on("drain", go);
      socket.on("close", go);
    });
  }

  function serve(socket: Socket): void {
    const pid = 1000 + sessions.size;
    const session: WireSession = { status: "I", cancelled: false, drop: () => socket.destroy() };
    let pending: Buffer = Buffer.alloc(0);
    let started = false;
    let parsed = "";
    let values: string[] = [];
    let turn = Promise.resolve();

    async function answer(sql: string): Promise<void> {
      texts.push(sql);
      session.cancelled = false;
      if (sql.includes("pg_cancel_backend(")) {
        const other = sessions.get(Number(values[0]));
        if (other !== undefined) other.cancelled = true;
        await send(
          socket,
          Buffer.concat([columns(["cancelled", 16]), row(other === undefined ? "f" : "t"), done("SELECT 1")]),
        );
        return;
      }
      const messages = answerTo(sql, session) ?? ownAnswer(sql, pid, session) ?? [done("SELECT 0")];
      for await (const part of messages) await send(socket, part);
    }

    const ready = () => send(socket, message("Z", Buffer.from(session.status)));

    function take(type: string, body: Buffer): void {
      if (type === "Q") {
        turn = turn.then(() => answer(body.toString("utf8", 0, body.length - 1))).then(ready);
      } else if (type === "P") {
        parsed = body.toString("utf8").split("\0")[1] ?? "";
      } else if (type === "B") {
        values = valuesOf(body);
      } else if (type === "E") {
        const sql = parsed;
        turn = turn.then(() => send(socket, Buffer.concat([message("1"), message("2")]))).then(() => answer(sql));
      } else if (type === "S") {
        turn = turn.then(ready);
      }
    }

    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, Buffer.from(chunk)]);
      // The startup message has no type byte; every later one opens with it.
      for (let at = started ? 1 : 0; pending.length >= at + 4; at = 1) {
        const size = at + pending.readInt32BE(at);
        if (pending.length < size) return;
        const type = started ? String.fromCharCode(pending[0] ?? 0) : "startup";
        const body = Buffer.from(pending.subarray(at + 4, size));
        pending = pending.subarray(size);
        if (type !== "startup") {
          take(type, body);
          continue;
        }
        if (body.readInt32BE(0) === CANCEL_REQUEST) {
          const other = sessions.get(body.readInt32BE(4));
          if (other !== undefined) other.cancelled = true;
          socket.end();
          return;
        }
        started = true;
        const greeting = signIn(sessions.size);
        sessions.set(pid, session);
        turn = send(
          socket,
          greeting ??
            Buffer.concat([asksFor(0), message("K", int(pid, 4), int(77, 4)), message("Z", Buffer.from("I"))]),
        );
      }
    });
  }

  const listening = createServer((raw) => {
    sockets.add(raw);
    raw.on("close", () => sockets.delete(raw));
    raw.on("error", () => {});
    if (leaf === undefined) {
      serve(raw);
      return;
    }
    raw.once("data", (chunk: Buffer) => {
      if (chunk.readInt32BE(4) !== SSL_REQUEST) {
        raw.destroy();
        return;
      }
      raw.write("S");
      const secure = new TLSSocket(raw, { isServer: true, cert: leaf.cert, key: leaf.key });
      secure.on("error", () => {});
      serve(secure);
    });
  });
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));

  return {
    port: (listening.address() as AddressInfo).port,
    texts,
    sent: () => sent,
    sessions: () => sessions.size,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => listening.close(() => resolve()));
    },
  };
}

/** The values of a Bind message, each as its text, a NULL as an empty one. */
function valuesOf(body: Buffer): string[] {
  let at = body.indexOf(0) + 1;
  at = body.indexOf(0, at) + 1;
  at += 2 + 2 * body.readInt16BE(at);
  const count = body.readInt16BE(at);
  at += 2;
  return Array.from({ length: count }, () => {
    const bytes = Math.max(0, body.readInt32BE(at));
    const value = body.toString("utf8", at + 4, at + 4 + bytes);
    at += 4 + bytes;
    return value;
  });
}
