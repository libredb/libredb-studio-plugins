/**
 * The wire messages of a MongoDB server inside a test, for the ones that drive the real `mongodb` driver: the frame of
 * a message, the command it holds, what mongod answers to the handshake, and a server that serves the documents of one
 * collection as its cursors' replies ask for them.
 */
import { createServer, type Server, type Socket } from "node:net";
import { BSON } from "mongodb";

const OP_REPLY = 1;
const OP_QUERY = 2004;
const OP_MSG = 2013;

/** One wire message: a header of length, request id, response-to and op code, then `body`. */
function frame(requestId: number, opCode: number, body: Buffer): Buffer {
  const header = Buffer.alloc(16);
  header.writeInt32LE(16 + body.length, 0);
  header.writeInt32LE(requestId + 1000, 4);
  header.writeInt32LE(requestId, 8);
  header.writeInt32LE(opCode, 12);
  return Buffer.concat([header, body]);
}

/** A regular expression as the message holds it, which JavaScript need not be able to build. */
const AS_SENT = { bsonRegExp: true };

/** The command document of an OP_QUERY or an OP_MSG message, with its op code. */
function commandOf(message: Buffer): { opCode: number; requestId: number; command: BSON.Document } {
  const requestId = message.readInt32LE(4);
  const opCode = message.readInt32LE(12);
  if (opCode === OP_QUERY) {
    const nameEnd = message.indexOf(0, 20);
    const at = nameEnd + 1 + 8;
    return {
      opCode,
      requestId,
      command: BSON.deserialize(message.subarray(at, at + message.readInt32LE(at)), AS_SENT),
    };
  }
  // OP_MSG: flag bits, then a body section (kind 0) holding the command.
  const at = 21;
  return { opCode, requestId, command: BSON.deserialize(message.subarray(at, at + message.readInt32LE(at)), AS_SENT) };
}

/** Whether `command` is the handshake's, under either of its names. */
export function isHello(command: BSON.Document): boolean {
  return ["hello", "ismaster"].includes(Object.keys(command)[0]?.toLowerCase() ?? "");
}

/** mongod's answer to a handshake as a standalone, with `member` of a replica set beside it where one is given. */
export function helloAnswer(member: BSON.Document = {}): BSON.Document {
  return {
    helloOk: true,
    ismaster: true,
    isWritablePrimary: true,
    maxBsonObjectSize: 16777216,
    maxMessageSizeBytes: 48000000,
    maxWriteBatchSize: 100000,
    localTime: new Date(),
    logicalSessionTimeoutMinutes: 30,
    connectionId: 1,
    minWireVersion: 0,
    maxWireVersion: 21,
    readOnly: false,
    ...member,
    ok: 1,
  };
}

/** Answers every message read from `socket` with what `answerTo` says of its command, reading whole frames. */
export function speakMongo(socket: Socket, answerTo: (command: BSON.Document) => BSON.Document): void {
  let pending = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4 && pending.length >= pending.readInt32LE(0)) {
      const message = pending.subarray(0, pending.readInt32LE(0));
      pending = pending.subarray(message.length);
      const { opCode, requestId, command } = commandOf(message);
      const document = BSON.serialize(answerTo(command));
      if (opCode === OP_QUERY) {
        const prefix = Buffer.alloc(20);
        prefix.writeInt32LE(1, 16);
        socket.write(frame(requestId, OP_REPLY, Buffer.concat([prefix, document])));
      } else {
        socket.write(frame(requestId, OP_MSG, Buffer.concat([Buffer.alloc(5), document])));
      }
    }
  });
  socket.on("error", () => socket.destroy());
}

/** A server that serves the documents a test names, and what its cursors were asked for. */
export interface DocumentServer {
  readonly port: number;
  /** How many documents each reply of a cursor was asked for, in order; undefined where a command named no number. */
  readonly asked: (number | undefined)[];
  /** How many cursors were ended before their last document. */
  readonly killed: () => number;
  close(): Promise<void>;
}

/** What mongod holds one reply's documents to, whatever number of them it was asked for. */
const REPLY_MAX_BYTES = 16 * 1_048_576;

/** How many of `documents` one reply holds that was asked for `size` of them, at least one. */
function fitting(documents: readonly BSON.Document[], size: number): number {
  let bytes = 0;
  let count = 0;
  while (count < Math.min(size, documents.length)) {
    bytes += BSON.calculateObjectSize(documents[count]!);
    if (count > 0 && bytes > REPLY_MAX_BYTES) break;
    count += 1;
  }
  return count;
}

/**
 * A mongod on a loopback port whose every `find` and `aggregate` answers `documents`, one cursor at a time, and every
 * `distinct` their values of its field. Its `currentOp` lists one `find` for each document, which it filters by, an
 * explain answers the command it was asked about beside the plan, and `listCollections` answers `catalog`.
 */
export async function documentServer(
  documents: readonly BSON.Document[],
  catalog: readonly BSON.Document[] = [],
): Promise<DocumentServer> {
  const asked: (number | undefined)[] = [];
  const sockets = new Set<Socket>();
  let killed = 0;
  let rest: readonly BSON.Document[] = [];
  /** A reply of the documents that follow, as many as `size`, or the server's own number, and the cursor's id. */
  const reply = (batch: "firstBatch" | "nextBatch", ns: string, size: number | undefined): BSON.Document => {
    asked.push(size);
    const count = fitting(rest, size ?? 101);
    const answered = rest.slice(0, count);
    rest = rest.slice(count);
    return { cursor: { [batch]: answered, id: BSON.Long.fromNumber(rest.length > 0 ? 7 : 0), ns }, ok: 1 };
  };
  const answerTo = (command: BSON.Document): BSON.Document => {
    if (isHello(command)) return helloAnswer();
    const name = Object.keys(command)[0] ?? "";
    const ns = `${command.$db}.${name === "getMore" ? command.collection : command[name]}`;
    if (name === "getMore") return reply("nextBatch", ns, command.batchSize);
    if (name === "killCursors") {
      killed += 1;
      return { cursorsKilled: command.cursors, ok: 1 };
    }
    if (name === "distinct") return { values: documents.map((document) => document[command.key]), ok: 1 };
    if (name === "currentOp") {
      return { inprog: documents.map((filter) => ({ op: "query", command: { find: "things", filter } })), ok: 1 };
    }
    if (name === "explain")
      return { queryPlanner: { winningPlan: { stage: "SCAN" } }, command: command.explain, ok: 1 };
    if (name === "listCollections") {
      return { cursor: { firstBatch: catalog, id: BSON.Long.ZERO, ns: `${command.$db}.$cmd.listCollections` }, ok: 1 };
    }
    if (name !== "find" && name !== "aggregate") return { ok: 1 };
    rest = command.limit === undefined ? documents : documents.slice(0, command.limit);
    return reply("firstBatch", ns, name === "find" ? command.batchSize : command.cursor.batchSize);
  };
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    speakMongo(socket, answerTo);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    port,
    asked,
    killed: () => killed,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
