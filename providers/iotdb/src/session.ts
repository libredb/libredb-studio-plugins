/**
 * One signed-in session: a socket and one user, in one of the two models. One request is out at a time, so the next
 * frame is its answer, and an answer that names another request ends the session. Nothing is sent twice.
 *
 * The first message holds the password, so it is sent only after TLS stands.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import type { ConnectionOptions } from "./connection-options";
import { dial } from "./dial";
import {
  ConnectionLostError,
  connectionError,
  NOT_IOTDB,
  PART_TOO_LARGE,
  stopped,
  IotdbError,
  TLS_WANTED,
  UNANSWERED,
  unreadable,
} from "./errors";
import { exceptionOf, refusalOf, type ServerFailure, signInExceptionOf, signInRefusalOf } from "./refusals";
import { decodeReply, encodeCall, type Field, ThriftException, ThriftStruct, TYPE } from "./thrift";
import { unansweredFailure } from "./tls-failure";
import { openTransport } from "./transport";
import type { Precision } from "./values";

/** The most of one message. */
const MAX_PART_MIB = 64;
const STEP_TIMEOUT_MS = 8_000;
/** What the goodbye of a session may take before its socket ends all the same. */
const GOODBYE_MS = 1_000;
/** More columns than a result anybody reads, so no answer makes the package hold more. */
const MAX_COLUMNS = 10_000;
/** More blocks than a part has, the smallest of which take many times their size once they are read. */
const MAX_BLOCKS = 10_000;
/** The version of the client's protocol: the one both tested servers speak. */
const PROTOCOL = 2;
/** The answers that are a success; 400 names another node that would be nearer, which is not gone to. */
const SUCCESS: ReadonlySet<number> = new Set([200, 400]);
/** The column of the block's own time, in the place of a number. */
export const TIME_PLACE = -1;

export interface HeadColumn {
  readonly name: string;
  /** The server's word for the type. */
  readonly type: string;
  /** Which column of a block holds it, `TIME_PLACE` for the block's time. */
  readonly place: number;
}

/** Some blocks of a result, and whether more follow. */
export interface Part {
  readonly blocks: readonly Buffer[];
  readonly more: boolean;
}

/** The head of a result and its first part. */
export interface ResultHead {
  readonly id: bigint;
  readonly statement: string;
  readonly columns: readonly HeadColumn[];
  readonly first: Part;
}

/** What a statement answered: rows, or that it was carried out, since the server counts none. */
export type StatementAnswer = { readonly head: ResultHead } | { readonly done: true };

export interface Asked {
  /** The rows a part has at the least, where there are so many. */
  readonly fetchSize: number;
  /** How long the server works on the statement before it ends it by itself. */
  readonly timeoutMs: number;
  /** Called as the last of the statement is handed to the socket. */
  readonly onSent?: () => void;
}

export interface Session {
  /** The unit of the server's times, which a server of the 1.3 line does not say at the sign-in. */
  readonly precision: Precision | undefined;
  statement(sql: string, asked: Asked): Promise<StatementAnswer>;
  /** The next part of a result whose last part said that more follow. */
  part(head: ResultHead, asked: Pick<Asked, "fetchSize" | "timeoutMs">): Promise<Part>;
  /**
   * Ends the session; every call answers `reason` from then on. Where nothing is out, the server is told that `head` is
   * no longer read and that the session is over; otherwise the socket ends at once.
   */
  end(reason: IotdbError, head?: ResultHead): void;
}

/** The failure an answer's status states, or undefined for a success. */
function failureOf(answer: ThriftStruct): ServerFailure | undefined {
  const status = answer.struct(1);
  const code = status?.number(1);
  if (status === undefined || code === undefined) throw unreadable();
  return SUCCESS.has(code) ? undefined : { code, message: status.text(2) ?? "" };
}

function partOf(answer: ThriftStruct, blocks: number, more: number): Part {
  const list = answer.list(blocks);
  if (list !== undefined && list.count > MAX_BLOCKS) throw unreadable();
  return { blocks: [...(list?.binaries() ?? [])], more: answer.boolean(more) ?? fail() };
}

const textsOf = (values: Iterable<Buffer>): readonly string[] => Array.from(values, (value) => value.toString("utf8"));

/**
 * The place of each column in a block: the list of a newer server, or a map by name, or their order where the answer
 * has neither.
 */
function placesOf(answer: ThriftStruct, names: readonly string[]): readonly number[] {
  const list = answer.list(17);
  if (list !== undefined) {
    if (list.count !== names.length) throw unreadable();
    return [...list.numbers()];
  }
  const map = answer.map(9);
  if (map === undefined) return names.map((_, at) => at);
  if (map.count > MAX_COLUMNS) throw unreadable();
  const places = new Map<string, unknown>();
  for (const [name, place] of map.entries()) places.set(String(name), place);
  return names.map((name) => {
    const place = places.get(name);
    if (typeof place !== "number") throw unreadable();
    return place;
  });
}

/** The columns of a result as it shows them; the time of its rows is no column of the head but the first of them. */
function columnsOf(answer: ThriftStruct): readonly HeadColumn[] {
  const [names, types] = [answer.list(3), answer.list(6)];
  if (names === undefined || types === undefined || names.count !== types.count || names.count > MAX_COLUMNS) {
    throw unreadable();
  }
  const [heads, words] = [textsOf(names.binaries()), textsOf(types.binaries())];
  const places = placesOf(answer, heads);
  const columns = heads.map((name, at) => ({ name, type: words[at]!, place: places[at]! }));
  const timed = answer.boolean(5) === false && !places.includes(TIME_PLACE);
  return timed ? [{ name: "Time", type: "TIMESTAMP", place: TIME_PLACE }, ...columns] : columns;
}

/** The unit of the server's times by the server's word for it. */
export function precisionNamed(word: unknown): Precision {
  if (word === "ms" || word === "us" || word === "ns") return word;
  throw connectionError("The server states a unit of its times this package does not know.");
}

function precisionOf(answer: ThriftStruct): Precision | undefined {
  for (const [key, value] of answer.map(4)?.entries() ?? []) {
    if (String(key) !== "timestamp_precision") continue;
    return precisionNamed(String(value));
  }
  return undefined;
}

/** Opens a session, which `signal` ends while it is being opened; from then on `end` alone does. */
export async function openSession(
  options: ConnectionOptions,
  egress: SocketEgress | undefined,
  signal: AbortSignal,
): Promise<Session> {
  const { endpoint, dialect, user, password, database, timezone, secretForms } = options;
  const socket = await dial(endpoint, egress, signal);
  const transport = openTransport(socket, {
    maxFrameBytes: MAX_PART_MIB * 1_048_576,
    failures: {
      // The type and the version a TLS alert begins with, which answers a message in the clear.
      foreign: (length) => connectionError(length >>> 16 === 0x1503 ? TLS_WANTED : NOT_IOTDB),
      tooLarge: () => new IotdbError("query", PART_TOO_LARGE),
      unreadable,
      lost: (code, answered) => (answered ? new ConnectionLostError() : unansweredFailure(endpoint, code)),
    },
  });
  const onAbort = (): void => transport.end(stopped(signal));
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  let sequence = 0;
  let isOut = false;
  let signedIn = false;

  const failureTold = (error: unknown): Error => {
    if (error instanceof ThriftException) {
      return signedIn ? exceptionOf(error, secretForms) : signInExceptionOf(error, timezone);
    }
    // What another service answers a sign-in with is no message of this protocol.
    return signedIn ? (error as Error) : connectionError(NOT_IOTDB);
  };
  /** Ends the session with a message that is not the answer to what was asked: what follows cannot be placed. */
  const read = <T>(work: () => T): T => {
    try {
      return work();
    } catch (error) {
      const failure = failureTold(error);
      transport.end(failure);
      throw failure;
    }
  };

  const callOf = (name: string, fields: readonly Field[]): Buffer => {
    sequence += 1;
    return encodeCall(name, sequence, fields);
  };

  const ask = async (name: string, fields: readonly Field[], onSent?: () => void): Promise<ThriftStruct> => {
    const call = callOf(name, fields);
    isOut = true;
    try {
      const reply = await transport.request(call, onSent);
      return read(() => decodeReply(reply, name, sequence));
    } finally {
      isOut = false;
    }
  };

  /** One of the calls whose one argument is a struct and which answer one. */
  const askFor = async (name: string, request: readonly Field[], onSent?: () => void): Promise<ThriftStruct> => {
    const reply = await ask(name, [[1, TYPE.struct, request]], onSent);
    return read(() => reply.struct(0) ?? fail());
  };

  const signIn = async () => {
    const silent = setTimeout(() => transport.end(connectionError(UNANSWERED)), STEP_TIMEOUT_MS);
    try {
      const db: Record<string, string> = database === undefined ? {} : { db: database };
      const answer = await askFor("openSession", [
        [1, TYPE.i32, PROTOCOL],
        [2, TYPE.string, timezone],
        [3, TYPE.string, user],
        [4, TYPE.string, password],
        [5, TYPE.map, { version: "V_1_0", sql_dialect: dialect, ...db }],
      ]);
      const failure = read(() => failureOf(answer));
      if (failure !== undefined) throw signInRefusalOf(failure, secretForms);
      const id = read(() => answer.bigint(3) ?? fail());
      signedIn = true;
      const precision = read(() => precisionOf(answer));
      const numbered = await ask("requestStatementId", [[1, TYPE.i64, id]]);
      return { id, precision, statementId: read(() => numbered.bigint(0) ?? fail()) };
    } finally {
      clearTimeout(silent);
    }
  };

  try {
    const { id, precision, statementId } = await signIn();
    return {
      precision,
      async statement(sql, { fetchSize, timeoutMs, onSent }) {
        const answer = await askFor(
          "executeStatementV2",
          [
            [1, TYPE.i64, id],
            [2, TYPE.string, sql],
            [3, TYPE.i64, statementId],
            [4, TYPE.i32, fetchSize],
            [5, TYPE.i64, BigInt(timeoutMs)],
          ],
          onSent,
        );
        const failure = read(() => failureOf(answer));
        if (failure !== undefined) throw refusalOf(failure, secretForms);
        return read(() => {
          const query = answer.bigint(2);
          const columns = answer.list(3) === undefined ? [] : columnsOf(answer);
          if (query === undefined || columns.length === 0) return { done: true };
          return { head: { id: query, statement: sql, columns, first: partOf(answer, 13, 14) } };
        });
      },
      async part(head, { fetchSize, timeoutMs }) {
        const answer = await askFor("fetchResultsV2", [
          [1, TYPE.i64, id],
          [2, TYPE.string, head.statement],
          [3, TYPE.i32, fetchSize],
          [4, TYPE.i64, head.id],
          [5, TYPE.bool, true],
          [6, TYPE.i64, BigInt(timeoutMs)],
          [7, TYPE.i64, statementId],
        ]);
        const failure = read(() => failureOf(answer));
        if (failure !== undefined) throw refusalOf(failure, secretForms);
        return read(() => partOf(answer, 6, 7));
      },
      end(reason, head) {
        if (isOut) return transport.end(reason);
        const unread: readonly Field[] = [
          [1, TYPE.i64, id],
          [2, TYPE.i64, head?.id],
          [3, TYPE.i64, statementId],
        ];
        transport.endAfter(
          [
            ...(head === undefined ? [] : [callOf("closeOperation", [[1, TYPE.struct, unread]])]),
            callOf("closeSession", [[1, TYPE.struct, [[1, TYPE.i64, id]]]]),
          ],
          reason,
          GOODBYE_MS,
        );
      },
    };
  } catch (error) {
    transport.end(error as Error);
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function fail(): never {
  throw unreadable();
}
