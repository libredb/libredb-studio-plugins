/**
 * A server that speaks MySQL's wire protocol as far as a test over the real mysql2 driver needs it, on mysql2's own
 * server class.
 *
 * It answers each statement with the steps the test gives for it and takes the next step only once the network took the
 * one before, as MySQL does, so a test sees how much of an answer the driver took. It answers for itself what the
 * session sends around a statement: `BEGIN`, `COMMIT` and `ROLLBACK`, a `KILL QUERY` of a thread, a statement to
 * prepare, and an OK packet to every other text the test gives no answer for, the connect probes included.
 */
import type { AddressInfo, Socket } from "node:net";
import mysql2 from "mysql2";

/** `SERVER_STATUS_IN_TRANS`, `SERVER_STATUS_AUTOCOMMIT` and `SERVER_MORE_RESULTS_EXISTS`. */
const IN_TRANSACTION = 1;
const AUTOCOMMIT = 2;
const MORE_RESULTS = 8;

const UTF8MB4 = 224;

/** The part of mysql2's server-side connection this server drives. */
interface ServerConnection {
  sequenceId: number;
  /** The number of the next frame, where the connection is compressed. */
  compressedSequenceId: number;
  readonly stream: Socket;
  serverHandshake(args: Record<string, unknown>): void;
  on(event: "query" | "stmt_prepare", listener: (sql: string) => void): void;
  on(event: "stmt_execute", listener: (statementId: number) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  writeError(args: { message: string; code: number }): void;
  writeOk(args: { affectedRows?: number; serverStatus: number }): void;
  writeEof(warnings: number, statusFlags: number): void;
  writeColumns(columns: Record<string, unknown>[]): void;
  writeTextRow(values: unknown[]): void;
  writeBinaryRow(values: unknown[]): void;
  writePacket(packet: unknown): void;
}

/** mysql2's compressed frames, which its server class does not take up by itself: the package exports no path to them. */
const { enableCompression } = (await import(
  new URL("lib/compressed_protocol.js", import.meta.resolve("mysql2/package.json")).href
)) as { enableCompression(connection: ServerConnection): void };

interface DriverServer {
  readonly _server: { address(): AddressInfo };
  listen(port: number, host: string, callback: () => void): void;
  on(event: "connection", listener: (connection: ServerConnection) => void): void;
  close(callback: () => void): void;
}

/** One session, as the answer to a statement may read and change it. */
export interface WireSession {
  readonly threadId: number;
  inTransaction: boolean;
  /** Whether a `KILL QUERY` named this session since its statement came. */
  killed: boolean;
  /** Ends the session as a server that goes away does. */
  drop(): void;
}

/** One step of an answer: what it writes on the session's connection, in the statement's protocol. */
export type WireStep = (connection: ServerConnection, session: WireSession, prepared: boolean) => void | Promise<void>;
export type WireAnswer = Iterable<WireStep>;

/** A column's name, its protocol type code, and whether its values are binary. */
export type WireColumn = readonly [name: string, type: number, binary?: boolean];

const statusOf = (session: WireSession, more: boolean): number =>
  AUTOCOMMIT | (session.inTransaction ? IN_TRANSACTION : 0) | (more ? MORE_RESULTS : 0);

/** A result set's column definitions; text as utf8mb4. */
export function columns(fields: readonly WireColumn[]): WireStep {
  return (connection) =>
    connection.writeColumns(
      fields.map(([name, columnType, binary = false]) => ({
        catalog: "def",
        schema: "app",
        table: "t",
        orgTable: "t",
        name,
        orgName: name,
        characterSet: binary ? 63 : UTF8MB4,
        columnLength: 4_000,
        columnType,
        flags: binary ? 128 : 0,
        decimals: 0,
      })),
    );
}

/** Rows of a result set, each cell as its text; null for a NULL, in the text protocol only. */
export function rows(cells: readonly (readonly (string | null)[])[]): WireStep {
  return (connection, _session, prepared) => {
    for (const row of cells) {
      if (prepared) connection.writeBinaryRow([...row]);
      else connection.writeTextRow([...row]);
    }
  };
}

/**
 * A frame of a compressed connection that says it holds 100,000 bytes and cannot be inflated, and `behind` bytes that
 * come after it, all in one write: a server that is not read from any more keeps what is left of them.
 */
export function brokenFrame(behind: number): WireStep {
  return ({ stream, compressedSequenceId: number }) => {
    const frame = (length: number, inflated: number, fill: number) => {
      const bytes = Buffer.alloc(7 + length, fill);
      bytes.writeUIntLE(length, 0, 3);
      bytes[3] = number;
      bytes.writeUIntLE(inflated, 4, 3);
      return bytes;
    };
    stream.write(Buffer.concat([frame(100, 100_000, 0xff), frame(behind, 0, 0)]));
  };
}

/** `steps` in one write, which the driver reads in one piece while it is under 64 KiB. */
export function together(...steps: readonly WireStep[]): WireStep {
  return (connection, session, prepared) => {
    connection.stream.cork();
    for (const step of steps) step(connection, session, prepared);
    connection.stream.uncork();
  };
}

/** The end of a result set, `more` where another result follows it. */
export function endOfRows(more = false): WireStep {
  return (connection, session) => connection.writeEof(0, statusOf(session, more));
}

/** An OK packet, `more` where another result follows it. */
export function ok(affectedRows = 0, more = false): WireStep {
  return (connection, session) => connection.writeOk({ affectedRows, serverStatus: statusOf(session, more) });
}

/** An error, which ends the answer. */
export function failure(code: number, message: string): WireStep {
  return (connection) => connection.writeError({ code, message });
}

/** A packet mysql2's server side has no writer for. */
export function rawPacket(payload: Buffer) {
  const buffer = Buffer.concat([Buffer.alloc(4), payload]);
  return {
    buffer,
    length: () => payload.length,
    writeHeader(sequenceId: number) {
      buffer.writeUIntLE(payload.length, 0, 3);
      buffer[3] = sequenceId;
    },
  };
}

/** The answer to a statement to prepare: its id and its count of parameters, whose definitions mysql2 does not need. */
function prepared(connection: ServerConnection, id: number, parameters: number): void {
  const payload = Buffer.alloc(12);
  payload.writeUInt32LE(id, 1);
  payload.writeUInt16LE(parameters, 7);
  connection.writePacket(rawPacket(payload));
  if (parameters > 0) connection.writeEof(0, AUTOCOMMIT);
}

export interface WireServer {
  readonly port: number;
  /** Every statement the server was asked to run, in order, with the thread it came on. */
  readonly statements: readonly { readonly sql: string; readonly threadId: number }[];
  /** The sessions it took. */
  sessions(): number;
  /** How many of their connections are open. */
  open(): number;
  close(): Promise<void>;
}

/** Settles once the network took what was written on `stream`, or its client is gone. */
async function drained(stream: Socket): Promise<void> {
  if (stream.destroyed || !stream.writableNeedDrain) return;
  await new Promise<void>((resolve) => {
    const go = () => {
      stream.off("drain", go);
      stream.off("close", go);
      resolve();
    };
    stream.on("drain", go);
    stream.on("close", go);
  });
}

/** The next packet `connection` gets is a command, whose packets and frames are numbered from 0. */
function awaitsCommand(connection: ServerConnection): void {
  connection.sequenceId = 0;
  connection.compressedSequenceId = 0;
}

/**
 * A server on 127.0.0.1 that answers a statement with what `answerTo` gives for it, in compressed frames where it is
 * `compressed`, which its client has to ask for then.
 */
export async function wireServer(
  answerTo: (sql: string, session: WireSession) => WireAnswer | undefined,
  { compressed = false }: { readonly compressed?: boolean } = {},
): Promise<WireServer> {
  const statements: { sql: string; threadId: number }[] = [];
  const sessions = new Map<number, WireSession>();
  const sockets = new Set<Socket>();
  const server = (mysql2 as unknown as { createServer(): DriverServer }).createServer();

  function ownAnswer(sql: string, session: WireSession): WireAnswer {
    const killed = /^KILL QUERY (\d+)$/.exec(sql);
    if (killed !== null) {
      const other = sessions.get(Number(killed[1]));
      if (other !== undefined) other.killed = true;
    }
    if (sql === "BEGIN") session.inTransaction = true;
    if (sql === "COMMIT" || sql === "ROLLBACK") session.inTransaction = false;
    return [ok()];
  }

  server.on("connection", (connection) => {
    const { stream } = connection;
    sockets.add(stream);
    stream.on("close", () => sockets.delete(stream));
    const session: WireSession = {
      threadId: sessions.size + 1,
      inTransaction: false,
      killed: false,
      drop: () => stream.destroy(),
    };
    sessions.set(session.threadId, session);
    connection.serverHandshake({
      protocolVersion: 10,
      serverVersion: "8.4.0-fake",
      connectionId: session.threadId,
      statusFlags: AUTOCOMMIT,
      characterSet: 45,
      capabilityFlags: 0xffffff,
      // mysql2's server side does not number the packet that ends the handshake, nor begin again after it.
      authCallback: (_client: unknown, done: (error: null) => void) => {
        connection.sequenceId = 2;
        done(null);
        awaitsCommand(connection);
        if (compressed) enableCompression(connection);
      },
    });
    // The client's QUIT, and a socket it closed, surface here: the end of a conversation.
    connection.on("error", () => {});

    async function answer(sql: string, asPrepared: boolean): Promise<void> {
      statements.push({ sql, threadId: session.threadId });
      session.killed = false;
      // mysql2's server side never restarts its packet counter, which each answer begins one past the command's.
      connection.sequenceId = 1;
      for (const step of answerTo(sql, session) ?? ownAnswer(sql, session)) {
        if (stream.destroyed) return;
        // oxlint-disable-next-line no-await-in-loop -- the steps are sent in their order.
        await step(connection, session, asPrepared);
        // oxlint-disable-next-line no-await-in-loop -- a step waits for the network to take the one before.
        await drained(stream);
      }
      awaitsCommand(connection);
    }

    const texts: string[] = [];
    connection.on("query", (sql) => void answer(sql, false));
    connection.on("stmt_prepare", (sql) => {
      // mysql2's server side reports a text that begins with SET here, though its client awaits the statement's answer.
      if (sql.startsWith("SET ")) {
        void answer(sql, false);
        return;
      }
      texts.push(sql);
      connection.sequenceId = 1;
      prepared(connection, texts.length, sql.split("?").length - 1);
      awaitsCommand(connection);
    });
    connection.on("stmt_execute", (id) => void answer(texts[id - 1]!, true));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    port: server._server.address().port,
    statements,
    sessions: () => sessions.size,
    open: () => sockets.size,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
