/**
 * One signed-in session: a socket, its WebSocket and one user. One request is out at a time, so the next message is its
 * answer, and an answer that names another request ends the session. Nothing is sent twice.
 *
 * The first message holds the password, so it is sent only after TLS and the upgrade are done.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import type { ConnectionOptions } from "./connection-options";
import { dial } from "./dial";
import {
  ConnectionLostError,
  connectionError,
  NOT_TDENGINE,
  PART_TOO_LARGE,
  REDIRECTED,
  stopped,
  TdengineError,
  UNANSWERED,
  unreadable,
} from "./errors";
import { readFailureOf, refusalOf, type ServerFailure, signInRefusalOf } from "./refusals";
import { type Message, openWebSocket, type WebSocketOptions } from "./websocket";

const MIB = 1_048_576;
/** The most of one message: a block of rows, and anything else. */
const MAX_BLOCK_MIB = 64;
const MAX_TEXT_MIB = 4;
const STEP_TIMEOUT_MS = 8_000;
/** More columns than any table of the server has, so no answer makes the package hold more. */
const MAX_COLUMNS = 10_000;
/** What the server's own number of an error is written in; the bits above it say where it arose. */
const CODE_BITS = 0xffff;
const TIMESTAMP = 9;
const FETCH_BLOCK = BigInt(7);
const BLOCK_MESSAGE_AT = 42;

/** The head of a result: its columns, and the number its blocks are asked for by. */
export interface ResultHead {
  readonly id: bigint;
  readonly columns: readonly HeadColumn[];
}

export interface HeadColumn {
  readonly name: string;
  /** The server's number of the type. */
  readonly type: number;
  /** The digits of a decimal, or the unit of a time: 0, 1 and 2 are milli-, micro- and nanoseconds. */
  readonly precision: number;
  readonly scale: number;
}

/** What a statement answered: rows to ask for, or the rows it changed. */
export type StatementAnswer = { readonly head: ResultHead } | { readonly affected: number };

export interface Session {
  /** The server's version as the sign-in answered it, or an empty text. */
  readonly version: string;
  /** Sends one statement under the number `request`, which the server's own list shows, or under the next of its own. */
  statement(sql: string, request?: number): Promise<StatementAnswer>;
  /** The next block of a result, or undefined at its end. */
  block(head: ResultHead): Promise<Buffer | undefined>;
  /** Ends the session; every call answers `reason` from then on. */
  end(reason: TdengineError): void;
}

const WEB_SOCKET: Omit<WebSocketOptions, "request"> = {
  bounds: {
    headBytes: 16_384,
    headTimeoutMs: STEP_TIMEOUT_MS,
    textBytes: MAX_TEXT_MIB * MIB,
    binaryBytes: MAX_BLOCK_MIB * MIB,
  },
  failures: {
    refused: (status) =>
      connectionError(status !== undefined && status >= 300 && status < 400 ? REDIRECTED : NOT_TDENGINE),
    silent: () => connectionError(UNANSWERED),
    unreadable,
    tooLarge: () => new TdengineError("query", PART_TOO_LARGE),
    lost: () => new ConnectionLostError(),
  },
};

function isCount(value: unknown, most = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= most;
}

/** The members of a text answer to `action`, checked to be the answer to `request`. */
function answerOf(message: Message, action: string, request: number): Readonly<Record<string, unknown>> {
  if (!("text" in message)) throw unreadable();
  let body: unknown;
  try {
    body = JSON.parse(message.text);
  } catch {
    throw unreadable();
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw unreadable();
  const answer = body as Readonly<Record<string, unknown>>;
  if (answer.action !== action || answer.req_id !== request || !isCount(answer.code)) throw unreadable();
  return answer;
}

/** The failure an answer states, or undefined for a success. */
function failureOf({ code, message }: Readonly<Record<string, unknown>>): ServerFailure | undefined {
  if (code === 0) return undefined;
  return { code: (code as number) & CODE_BITS, message: typeof message === "string" ? message : "" };
}

/**
 * The times of a result share one unit, which the result states; a column repeats it on some servers and says 0 on
 * others.
 */
function headOf(answer: Readonly<Record<string, unknown>>): ResultHead {
  const { id, fields_count: count, precision: unit } = answer;
  const lists = [answer.fields_names, answer.fields_types, answer.fields_precisions, answer.fields_scales];
  const [names, types, precisions, scales] = lists;
  if (!isCount(id) || !isCount(count, MAX_COLUMNS) || count === 0 || !isCount(unit, 255)) throw unreadable();
  if (!lists.every((list) => Array.isArray(list) && list.length === count)) throw unreadable();
  const columns = (names as readonly unknown[]).map((name, at) => {
    const [type, precision, scale] = [types, precisions, scales].map((list) => (list as readonly unknown[])[at]);
    if (typeof name !== "string" || !isCount(type, 255) || !isCount(precision, 255) || !isCount(scale, 255)) {
      throw unreadable();
    }
    return { name, type, precision: type === TIMESTAMP ? unit : precision, scale };
  });
  return { id: BigInt(id), columns };
}

function blockRequest(request: number, id: bigint): Buffer {
  const body = Buffer.alloc(26);
  body.writeBigUInt64LE(BigInt(request), 0);
  body.writeBigUInt64LE(id, 8);
  body.writeBigUInt64LE(FETCH_BLOCK, 16);
  body.writeUInt16LE(1, 24);
  return body;
}

/** The block of an answer to a block request, undefined at the end of the result, or the failure it states. */
function blockOf(message: Message, request: number, id: bigint): Buffer | ServerFailure | undefined {
  if (!("binary" in message)) throw unreadable();
  const { binary: body } = message;
  if (body.length < BLOCK_MESSAGE_AT || body.readBigUInt64LE(8) !== FETCH_BLOCK) throw unreadable();
  if (body.readBigUInt64LE(26) !== BigInt(request)) throw unreadable();
  const code = body.readUInt32LE(34);
  const rest = BLOCK_MESSAGE_AT + body.readUInt32LE(38);
  if (body.length < rest) throw unreadable();
  if (code !== 0) return { code: code & CODE_BITS, message: body.toString("utf8", BLOCK_MESSAGE_AT, rest) };
  if (body.length < rest + 9 || body.readBigUInt64LE(rest) !== id) throw unreadable();
  if (body[rest + 8] !== 0) return undefined;
  if (body.length < rest + 13 || body.length !== rest + 13 + body.readUInt32LE(rest + 9)) throw unreadable();
  return body.subarray(rest + 13);
}

/** Opens a session, which `signal` ends while it is being opened; from then on `end` alone does. */
export async function openSession(
  options: ConnectionOptions,
  egress: SocketEgress | undefined,
  signal: AbortSignal,
): Promise<Session> {
  const { endpoint, user, password, database, timezone, secretForms } = options;
  const socket = await dial(endpoint, egress, signal);
  const connection = openWebSocket(socket, {
    ...WEB_SOCKET,
    request: { host: endpoint.display, path: "/ws", userAgent: "LibreDB-Studio" },
  });
  const onAbort = (): void => connection.end(stopped(signal));
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  let requests = 0;

  /** Ends the session with a message that is not the answer to what was asked: what follows cannot be placed. */
  const read = <T>(work: () => T): T => {
    try {
      return work();
    } catch (error) {
      connection.end(error as Error);
      throw error;
    }
  };

  const ask = async (action: string, request: number, args: Readonly<Record<string, unknown>>) => {
    connection.text(JSON.stringify({ action, args: { req_id: request, ...args } }));
    const message = await connection.next();
    return read(() => answerOf(message, action, request));
  };

  const signIn = async (): Promise<string> => {
    await connection.ready;
    const silent = setTimeout(() => connection.end(connectionError(UNANSWERED)), STEP_TIMEOUT_MS);
    try {
      const db = database === undefined ? {} : { db: database };
      requests += 1;
      const answer = await ask("conn", requests, { user, password, ...db, tz: timezone, app: "LibreDB-Studio" });
      const failure = failureOf(answer);
      if (failure !== undefined) throw signInRefusalOf(failure, options);
      return typeof answer.version === "string" ? answer.version : "";
    } finally {
      clearTimeout(silent);
    }
  };

  try {
    const version = await signIn();
    return {
      version,
      async statement(sql, request = (requests += 1)) {
        const answer = await ask("query", request, { sql });
        const failure = failureOf(answer);
        if (failure !== undefined) throw refusalOf(failure, secretForms);
        if (answer.is_update !== true) return { head: read(() => headOf(answer)) };
        const { affected_rows: affected } = answer;
        return { affected: isCount(affected) ? affected : 0 };
      },
      async block({ id }) {
        requests += 1;
        const request = requests;
        connection.binary(blockRequest(request, id));
        const message = await connection.next();
        const block = read(() => blockOf(message, request, id));
        if (block === undefined || Buffer.isBuffer(block)) return block;
        throw readFailureOf(block, secretForms);
      },
      end: (reason) => connection.end(reason),
    };
  } catch (error) {
    connection.end(error as Error);
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
