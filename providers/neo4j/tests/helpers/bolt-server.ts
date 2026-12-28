/**
 * A small Bolt 5.8 server on a loopback port, for tests that run the real driver.
 *
 * It answers the messages the driver sends in a session (HELLO, LOGON, RUN, PULL, DISCARD, RESET, GOODBYE) and streams what a
 * test's `serve` answers for a statement. It writes no faster than its socket takes the bytes, as a server does, so a
 * client that stops reading is seen as a stream that stands still; and a RESET ends a stream wherever it stands.
 */
import { createServer, type Socket } from "node:net";
import { driverReads, FAILURE, framed, IGNORED, pack, record, Struct, SUCCESS } from "./packstream";

/** What a statement answers. */
export interface Answer {
  readonly keys: readonly string[];
  /** The cells of each record, asked for only when the one before was written. */
  readonly rows: Iterable<readonly unknown[]>;
  /** The failure after the records. */
  readonly failure?: { readonly code: string; readonly message: string };
  /** Whether the end of the records never comes, until a RESET. */
  readonly endless?: boolean;
  /** What the end of the records waits for. */
  readonly endsAfter?: Promise<void>;
}

/** One connection as the server saw it. */
export interface Seen {
  /** The statements run over it. */
  readonly statements: string[];
  /** How many records each PULL asked for. */
  readonly pulls: number[];
  /** How many records were written. */
  records: number;
  resets: number;
  closed: boolean;
  /** Cuts it off. */
  destroy(): void;
}

/** How much of a message is written at a time. */
const PART_BYTES = 65_536;

const SIGNATURES = { HELLO: 0x01, GOODBYE: 0x02, RESET: 0x0f, RUN: 0x10, DISCARD: 0x2f, PULL: 0x3f, LOGON: 0x6a };

/** `hints` is what the server tells each connection of itself, such as when a silent one is lost. */
export async function boltServer(serve: (statement: string) => Answer, hints: Readonly<Record<string, unknown>> = {}) {
  const connections: Seen[] = [];
  const server = createServer((socket) => {
    connections.push(connection(socket, serve, hints));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    uri: `bolt://127.0.0.1:${port}`,
    connections,
    close() {
      for (const seen of connections) seen.destroy();
      server.close();
    },
  };
}

function connection(socket: Socket, serve: (statement: string) => Answer, hints: object): Seen {
  const seen: Seen = {
    statements: [],
    pulls: [],
    records: 0,
    resets: 0,
    closed: false,
    destroy: () => socket.destroy(),
  };
  let read = Buffer.alloc(0);
  let shaken = false;
  let message: Buffer[] = [];
  /** The rows of the running statement that no PULL took yet. */
  let running: { readonly answer: Answer; readonly rows: Iterator<readonly unknown[]> } | undefined;
  /** Raised by each RESET, so a stream knows that it was ended. */
  let turn = 0;
  let wake: (() => void) | undefined;
  /** The messages are answered one after the other. */
  let queue = Promise.resolve();

  const send = async (signature: number, ...fields: unknown[]) => write(pack(new Struct(signature, fields)));
  /**
   * In parts, each when the socket has room for it: Windows takes one write whole, whatever its size, while little waits in
   * its send buffer, so a record of 34 MB written at once would count as written to a client that reads nothing.
   */
  async function write(bytes: Buffer): Promise<void> {
    const all = framed(bytes);
    for (let at = 0; at < all.length; at += PART_BYTES) {
      if (seen.closed || socket.write(all.subarray(at, at + PART_BYTES))) continue;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }
  const go = () => {
    wake?.();
    wake = undefined;
  };

  async function pull(count: number, mine: number): Promise<void> {
    if (running === undefined || mine !== turn) return send(IGNORED);
    const { answer, rows } = running;
    for (let sent = 0; sent < count; sent++) {
      const next = rows.next();
      if (next.done) {
        if (answer.endless) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        await answer.endsAfter;
        if (mine !== turn) return send(IGNORED);
        running = undefined;
        if (answer.failure !== undefined) return send(FAILURE, answer.failure);
        return send(SUCCESS, { type: "r", t_last: 1, db: "neo4j" });
      }
      await write(record(next.value));
      if (mine !== turn) return send(IGNORED);
      if (seen.closed) return;
      seen.records++;
      // A turn of the loop, in which a RESET is read.
      if (sent % 100 === 99) await new Promise((resolve) => setImmediate(resolve));
    }
    return send(SUCCESS, { has_more: true });
  }

  async function answer(signature: number, fields: readonly unknown[], mine: number): Promise<void> {
    switch (signature) {
      case SIGNATURES.HELLO:
        return send(SUCCESS, { server: "Neo4j/5.26.31", connection_id: "bolt-1", hints });
      case SIGNATURES.RUN: {
        const statement = fields[0] as string;
        seen.statements.push(statement);
        const served = serve(statement);
        running = { answer: served, rows: served.rows[Symbol.iterator]() };
        return send(SUCCESS, { fields: served.keys, t_first: 1 });
      }
      case SIGNATURES.PULL:
        seen.pulls.push(Number((fields[0] as { n: unknown }).n));
        return pull(seen.pulls.at(-1)!, mine);
      case SIGNATURES.DISCARD:
        if (running === undefined || mine !== turn) return send(IGNORED);
        running = undefined;
        return send(SUCCESS, { type: "r", t_last: 1, db: "neo4j" });
      case SIGNATURES.RESET:
        running = undefined;
        return send(SUCCESS, {});
      case SIGNATURES.LOGON:
        return send(SUCCESS, {});
      default:
        throw new Error(`the test server has no answer to message ${signature.toString(16)}`);
    }
  }

  function take(bytes: Buffer): void {
    const { signature, fields } = driverReads(bytes);
    if (signature === SIGNATURES.GOODBYE) return void socket.end();
    if (signature === SIGNATURES.RESET) {
      seen.resets++;
      turn++;
      go();
    }
    const mine = turn;
    queue = queue.then(() => answer(signature, fields, mine));
  }

  socket.on("data", (bytes: Buffer) => {
    read = Buffer.concat([read, bytes]);
    if (!shaken) {
      if (read.length < 20) return;
      read = read.subarray(20);
      shaken = true;
      socket.write(Buffer.of(0, 0, 8, 5));
    }
    while (read.length >= 2) {
      const size = read.readUInt16BE(0);
      if (read.length < 2 + size) return;
      if (size > 0) message.push(read.subarray(2, 2 + size));
      read = read.subarray(2 + size);
      if (size === 0 && message.length > 0) {
        const whole = Buffer.concat(message);
        message = [];
        take(whole);
      }
    }
  });
  socket.on("drain", go);
  socket.on("error", () => undefined);
  socket.on("close", () => {
    seen.closed = true;
    go();
  });
  return seen;
}
