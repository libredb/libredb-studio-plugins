/**
 * A server in the place of taosAdapter: it takes the upgrade and the sign-in, answers each statement what a test hands
 * it, and lists the statements that have not answered, so a stop finds and ends them as the server does.
 */
import { createHash } from "node:crypto";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { blockAnswer, encodeBlock, type FakeColumn, serverFrame } from "./blocks";
import { PASSWORD, USER } from "./credentials";

export interface Failure {
  readonly code: number;
  readonly message: string;
}

export interface FakeRows {
  readonly columns: readonly FakeColumn[];
  /** The precision of its times, stated once for the whole result as every server does. */
  readonly precision?: number;
  /** The blocks, each a list of rows, its bytes, or the failure the reading ends with. */
  readonly blocks: Iterable<readonly (readonly unknown[])[] | Buffer | Failure | "silent" | "broken">;
}

/** "running" answers only once the statement was ended; "silent" never does; "broken" closes the socket. */
export type FakeAnswer = FakeRows | Failure | { readonly affected: number } | "running" | "silent" | "broken";

export interface FakeSession {
  /** What the sign-in held. */
  signIn: Readonly<Record<string, unknown>> | undefined;
  readonly statements: string[];
  readonly socket: Socket;
  /** Sends a message as if it answered something. */
  send(message: Readonly<Record<string, unknown>>): void;
}

export interface FakeTdengine {
  readonly port: number;
  readonly sessions: FakeSession[];
  /** The numbers of the statements that have not answered. */
  readonly running: Map<number, FakeSession>;
  /** Every statement so far, in the order it came. */
  statements(): string[];
  /** How many sessions are open. */
  open(): number;
  close(): Promise<void>;
}

export interface FakeOptions {
  /** What a statement answers; undefined for the server's own words on it. */
  readonly answer?: (sql: string, session: FakeSession) => FakeAnswer | undefined | Promise<FakeAnswer | undefined>;
  readonly version?: string;
  readonly signIn?: (args: Readonly<Record<string, unknown>>) => Failure | "silent" | undefined;
  /** What stands in place of the upgrade's answer. */
  readonly upgrade?: string | "silent";
  readonly kill?: Failure;
  /** How many lookups find nothing before the first that does. */
  readonly hiddenFor?: number;
  readonly killId?: string;
  readonly tls?: { readonly cert: string; readonly key: string };
}

const text = (name: string): FakeColumn => ({ name, type: 8 });
export const KILLED: Failure = { code: 557, message: "Query killed" };
export const oneText = (name: string, value: string): FakeRows => ({ columns: [text(name)], blocks: [[[value]]] });

const LOOKUP = /^SELECT kill_id FROM performance_schema\.perf_queries WHERE query_id = (\d+)$/;

/** Reads the masked frames a client sends. */
function clientFrames(onFrame: (opcode: number, body: Buffer) => void): (chunk: Buffer) => void {
  let kept = Buffer.alloc(0);
  return (chunk) => {
    kept = Buffer.concat([kept, chunk]);
    for (;;) {
      if (kept.length < 6) return;
      const short = kept[1]! & 0x7f;
      const at = short < 126 ? 2 : short === 126 ? 4 : 10;
      if (kept.length < at + 4) return;
      const length = short < 126 ? short : short === 126 ? kept.readUInt16BE(2) : Number(kept.readBigUInt64BE(2));
      if (kept.length < at + 4 + length) return;
      const mask = kept.subarray(at, at + 4);
      const body = Buffer.from(kept.subarray(at + 4, at + 4 + length)).map((byte, index) => byte ^ mask[index & 3]!);
      const opcode = kept[0]! & 0x0f;
      kept = kept.subarray(at + 4 + length);
      onFrame(opcode, Buffer.from(body));
    }
  };
}

export async function fakeTdengine(options: FakeOptions = {}): Promise<FakeTdengine> {
  const sessions: FakeSession[] = [];
  const running = new Map<number, FakeSession>();
  const sockets = new Set<Socket>();
  let hidden = options.hiddenFor ?? 0;

  const own = (sql: string): FakeAnswer => {
    if (sql === "SELECT server_version()") return oneText("server_version()", options.version ?? "3.4.4.2.community");
    if (sql === "SELECT timezone()") return oneText("timezone()", "UTC (UTC, +0000)");
    const lookup = LOOKUP.exec(sql)?.[1];
    if (lookup !== undefined) {
      hidden -= 1;
      const listed = running.has(Number(lookup)) && hidden < 0;
      return { columns: [text("kill_id")], blocks: listed ? [[[options.killId ?? `1a:${lookup.slice(0, 8)}`]]] : [] };
    }
    if (sql.startsWith("KILL QUERY ")) {
      if (options.kill !== undefined) return options.kill;
      const [number, session] = [...running][0] ?? [];
      if (number === undefined || session === undefined) return { code: 782, message: "Connection does not exist" };
      running.delete(number);
      session.send({ action: "query", req_id: number, ...KILLED });
      return { affected: 0 };
    }
    return { code: 9728, message: `syntax error near "${sql.slice(0, 20)}"` };
  };

  const serve = (socket: Socket): void => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    const results = new Map<bigint, Iterator<unknown> & { readonly columns: readonly FakeColumn[] }>();
    const send = (message: Readonly<Record<string, unknown>>): void => {
      if (!socket.destroyed)
        socket.write(serverFrame(0x81, JSON.stringify({ code: 0, message: "", timing: 1, ...message })));
    };
    const session: FakeSession = { signIn: undefined, statements: [], socket, send };

    const query = async (request: number, sql: string): Promise<void> => {
      session.statements.push(sql);
      const answer = (await options.answer?.(sql, session)) ?? own(sql);
      const about = { action: "query", req_id: request };
      if (answer === "broken") return void socket.destroy();
      if (answer === "silent") return;
      if (answer === "running") return void running.set(request, session);
      if ("code" in answer) return send({ ...about, ...answer });
      if ("affected" in answer) return send({ ...about, id: 0, is_update: true, affected_rows: answer.affected });
      const id = BigInt(results.size + 1);
      const { columns, blocks, precision = 0 } = answer;
      const iterator = blocks[Symbol.iterator]();
      results.set(id, { columns, next: () => iterator.next() });
      send({
        ...about,
        id: Number(id),
        is_update: false,
        affected_rows: 0,
        fields_count: columns.length,
        fields_names: columns.map(({ name }) => name),
        fields_types: columns.map(({ type }) => type),
        fields_lengths: columns.map(() => 8),
        fields_precisions: columns.map((column) => (column.type === 9 ? 0 : (column.precision ?? 0))),
        fields_scales: columns.map(({ scale }) => scale ?? 0),
        precision,
      });
    };

    const block = (body: Buffer): void => {
      const [request, id] = [body.readBigUInt64LE(0), body.readBigUInt64LE(8)];
      const result = results.get(id)!;
      const next = result.next();
      const value = next.value as readonly (readonly unknown[])[] | Buffer | Failure | "silent" | "broken";
      if (value === "silent") return;
      if (value === "broken") return void socket.destroy();
      const answer =
        next.done === true
          ? "end"
          : Buffer.isBuffer(value)
            ? { block: value }
            : "code" in value
              ? value
              : { block: encodeBlock(result.columns, value) };
      socket.write(serverFrame(0x82, blockAnswer(request, id, answer)));
    };

    const onFrame = clientFrames((opcode, body) => {
      if (opcode === 2) return block(body);
      if (opcode !== 1) return;
      const { action, args } = JSON.parse(body.toString("utf8")) as {
        readonly action: string;
        readonly args: Readonly<Record<string, unknown>>;
      };
      if (action === "query") return void query(args.req_id as number, args.sql as string);
      session.signIn = args;
      const refused = options.signIn?.(args);
      if (refused === "silent") return;
      const known = args.user === USER && args.password === PASSWORD;
      const failure = refused ?? (known ? undefined : { code: 855, message: "Authentication failure" });
      send({ action: "conn", req_id: args.req_id, version: options.version ?? "3.4.4.2.community", ...failure });
    });

    let head = "";
    const onHead = (chunk: Buffer): void => {
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      socket.off("data", onHead);
      if (options.upgrade === "silent") return;
      if (options.upgrade !== undefined) return void socket.write(options.upgrade);
      const key = /^Sec-WebSocket-Key: (\S+)$/im.exec(head)?.[1] ?? "";
      const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      sessions.push(session);
      socket.on("data", onFrame);
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      onFrame(Buffer.from(head.slice(end + 4), "latin1"));
    };
    socket.on("data", onHead);
  };

  const server: Server = options.tls === undefined ? createServer(serve) : createTlsServer(options.tls, serve);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    sessions,
    running,
    statements: () => sessions.flatMap(({ statements }) => statements),
    open: () => sockets.size,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
