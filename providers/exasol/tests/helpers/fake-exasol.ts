/**
 * A server in the place of Exasol, written from its public protocol: it takes TLS, the upgrade and the two steps of the
 * sign-in, answers each statement what a test hands it, gives long results in parts, and ends a statement that is asked
 * to end. It keeps every request, so a test sees what was sent and how often.
 */
import { constants, createHash, generateKeyPairSync, privateDecrypt } from "node:crypto";
import type { AddressInfo, Socket } from "node:net";
import { createServer } from "node:tls";
import { PASSWORD, USER } from "./credentials";
import { serverHead } from "./frames";
import { makeTlsMaterial } from "./tls-material";

export const MATERIAL = makeTlsMaterial();
const KEY = generateKeyPairSync("rsa", {
  modulusLength: 1024,
  publicKeyEncoding: { type: "pkcs1", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

export interface FakeColumn {
  readonly name: string;
  readonly type: string;
  readonly [fact: string]: unknown;
}

export interface Failure {
  readonly code: string;
  readonly text: string;
}

type Row = readonly unknown[];
export type Lost = "silent" | "broken";

export interface FakeRows {
  readonly columns: readonly FakeColumn[];
  readonly rows: readonly Row[];
  /** How many rows come with the answer: all of fewer than 1,000, and none of more, where a test says nothing. */
  readonly inline?: number;
  /** The most rows of one part. */
  readonly part?: number;
  /** What the reading from a place on answers in the place of rows. */
  readonly reading?: (start: number) => Failure | Lost | undefined;
}

/** "running" answers only once the statement is asked to end; "silent" never does; "broken" closes the socket. */
export type FakeAnswer = FakeRows | Failure | { readonly changed: number } | "running" | Lost;

export interface FakeSession {
  /** What the second step of the sign-in held, its password in the clear. */
  signIn: Readonly<Record<string, unknown>> | undefined;
  /** The password as it came. */
  encrypted: string;
  readonly statements: string[];
  /** The most rows each of them was to answer. */
  readonly most: number[];
  /** The command of each request, in the order they came. */
  readonly commands: string[];
  readonly socket: Socket;
  /** Sends a message as if it answered something. */
  send(message: unknown): void;
}

export interface FakeExasol {
  readonly port: number;
  readonly sessions: FakeSession[];
  /** Every statement but the package's own first one, in the order they came. */
  statements(): string[];
  /** How many requests to end a statement came. */
  aborts(): number;
  /** How many sessions are open. */
  open(): number;
  close(): Promise<void>;
}

export interface FakeOptions {
  /** What a statement answers; undefined for the server's own words on it. */
  readonly answer?: (sql: string, session: FakeSession) => FakeAnswer | undefined | Promise<FakeAnswer | undefined>;
  /** What a running statement answers once it is asked to end. */
  readonly ended?: FakeAnswer;
  /** What the package's own first statement answers; done where a test says nothing. */
  readonly preprocessor?: () => FakeAnswer | undefined;
  readonly release?: string;
  readonly protocol?: number;
  readonly attributes?: Readonly<Record<string, unknown>>;
  /** What the first step of the sign-in answers in the place of the server's key. */
  readonly login?: "silent" | { readonly publicKeyPem: string };
  readonly signIn?: Failure | Lost;
  /** What stands in place of the upgrade's answer. */
  readonly upgrade?: string | "silent";
}

export const NO_PREPROCESSOR = "ALTER SESSION SET SQL_PREPROCESSOR_SCRIPT=NULL";
const ENDED: Failure = { code: "R0003", text: "Client requested execution abort. (Session: 1234567890)" };
export const oneText = (name: string, value: string | null): FakeRows => ({
  columns: [{ name, type: "VARCHAR", size: 2_000 }],
  rows: [[value]],
});

/** A frame of the server's: whole, or with another first byte for a part of a message or a control frame. */
export function serverFrame(body: Buffer | string, first = 0x81): Buffer {
  const bytes = Buffer.from(body);
  return Buffer.concat([serverHead(bytes.length, first), bytes]);
}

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

/** The text a password was encrypted from: neither runtime takes its padding off by itself. */
export function decrypted(encrypted: string, key: string): string {
  const padded = privateDecrypt({ key, padding: constants.RSA_NO_PADDING }, Buffer.from(encrypted, "base64"));
  return padded.subarray(padded.indexOf(0, 2) + 1).toString("utf8");
}

const byColumn = (columns: readonly FakeColumn[], rows: readonly Row[]): readonly (readonly unknown[])[] =>
  columns.map((_, at) => rows.map((row) => row[at]));

const refused = ({ code, text }: Failure): unknown => ({ status: "error", exception: { text, sqlCode: code } });
const answered = (responseData: unknown): unknown => ({ status: "ok", responseData });
const changed = (rowCount: number): unknown =>
  answered({ results: [{ resultType: "rowCount", rowCount }], numResults: 1 });

export async function fakeExasol(options: FakeOptions = {}): Promise<FakeExasol> {
  const sessions: FakeSession[] = [];
  const sockets = new Set<Socket>();
  const release = options.release ?? "2026.2.0";

  const serve = (socket: Socket): void => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    const results: FakeRows[] = [];
    /** Where the statement of the session is, and whether it is to end as soon as it runs. */
    let isExecuting = false;
    let isRunning = false;
    let isToEnd = false;
    const send = (message: unknown): void => {
      if (!socket.destroyed) socket.write(serverFrame(JSON.stringify(message)));
    };
    const session: FakeSession = {
      signIn: undefined,
      encrypted: "",
      statements: [],
      most: [],
      commands: [],
      socket,
      send,
    };

    const answer = (what: FakeAnswer, most: number): void => {
      if (what === "broken") return void socket.destroy();
      if (what === "silent") return;
      if (what === "running") {
        if (isToEnd) return answer(options.ended ?? ENDED, most);
        return void (isRunning = true);
      }
      if ("code" in what) return send(refused(what));
      if ("changed" in what) return send(changed(what.changed));
      const rows = most === 0 ? what.rows : what.rows.slice(0, most);
      const inline = Math.min(rows.length, what.inline ?? (rows.length < 1_000 ? rows.length : 0));
      const hasHandle = inline < rows.length;
      if (hasHandle) results.push({ ...what, rows });
      const resultSet = {
        ...(hasHandle ? { resultSetHandle: results.length } : {}),
        numColumns: what.columns.length,
        numRows: rows.length,
        numRowsInMessage: inline,
        columns: what.columns.map(({ name, ...dataType }) => ({ name, dataType })),
        ...(inline === 0 ? {} : { data: byColumn(what.columns, rows.slice(0, inline)) }),
      };
      send(answered({ results: [{ resultType: "resultSet", resultSet }], numResults: 1 }));
    };

    const own = (sql: string): FakeAnswer => {
      if (sql.includes("'databaseProductVersion'")) return oneText("PARAM_VALUE", release);
      return { code: "42000", text: `syntax error, unexpected IDENTIFIER_ [line 1, column 1] (Session: 1234567890)` };
    };

    const execute = async (sql: string, most: number): Promise<void> => {
      session.statements.push(sql);
      session.most.push(most);
      if (sql === NO_PREPROCESSOR) return answer(options.preprocessor?.() ?? { changed: 0 }, most);
      isExecuting = true;
      isToEnd = false;
      const what = (await options.answer?.(sql, session)) ?? own(sql);
      answer(what, most);
      isExecuting = false;
    };

    const fetch = (handle: number, start: number): void => {
      const { columns, rows, part = 400, reading } = results[handle - 1]!;
      const instead = reading?.(start);
      if (instead === "broken") return void socket.destroy();
      if (instead === "silent") return;
      if (instead !== undefined) return send(refused(instead));
      const some = rows.slice(start, start + part);
      send(answered({ numRows: some.length, data: byColumn(columns, some) }));
    };

    const signIn = (request: Readonly<Record<string, unknown>>): void => {
      const password = decrypted(String(request.password), KEY.privateKey);
      session.signIn = { ...request, password };
      session.encrypted = String(request.password);
      if (options.signIn === "silent") return;
      if (options.signIn === "broken") return void socket.destroy();
      if (options.signIn !== undefined) return send(refused(options.signIn));
      if (request.username !== USER || password !== PASSWORD) {
        return send(refused({ code: "08004", text: "Connection exception - authentication failed." }));
      }
      send(answered({ sessionId: 1234567890, protocolVersion: options.protocol ?? 5, releaseVersion: release }));
    };

    const onFrame = clientFrames((opcode, body) => {
      if (opcode !== 1) return;
      const request = JSON.parse(body.toString("utf8")) as Readonly<Record<string, unknown>>;
      const command = String(request.command ?? "sign-in");
      session.commands.push(command);
      if (command === "login") {
        const { login = { publicKeyPem: KEY.publicKey } } = options;
        return void (login === "silent" || send(answered(login)));
      }
      if (command === "sign-in") return signIn(request);
      if (command === "getAttributes") {
        const attributes = { numericCharacters: ".,", datetimeFormat: "YYYY-MM-DD HH24:MI:SS.FF6" };
        return send({ status: "ok", attributes: { ...attributes, ...options.attributes } });
      }
      if (command === "fetch") return fetch(request.resultSetHandle as number, request.startPosition as number);
      if (command === "abortQuery") {
        // It has no answer of its own: only a statement that runs says something.
        if (isRunning) answer(options.ended ?? ENDED, 0);
        else isToEnd = isExecuting;
        isRunning = false;
        return;
      }
      const { resultSetMaxRows } = request.attributes as { readonly resultSetMaxRows: number };
      void execute(String(request.sqlText), resultSetMaxRows);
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

  const server = createServer(MATERIAL.server, serve);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    sessions,
    statements: () => sessions.flatMap(({ statements }) => statements).filter((sql) => sql !== NO_PREPROCESSOR),
    aborts: () => sessions.flatMap(({ commands }) => commands).filter((command) => command === "abortQuery").length,
    open: () => sockets.size,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
