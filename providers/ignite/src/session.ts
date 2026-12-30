/**
 * One signed-in connection to a node and the few operations the package asks of it. No other operation is written here,
 * so nothing but SQL reaches a cache. Nothing is sent twice.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { isTlsFailureCode } from "@libredb/provider-sdk/net";
import { type Reader, TYPE, Writer } from "./codec";
import type { ConnectionOptions } from "./connection-options";
import { dial } from "./dial";
import {
  CLOSED_UNANSWERED,
  ConnectionLostError,
  connectionError,
  type IgniteError,
  stopped,
  UNANSWERED,
  unreadable,
} from "./errors";
import { type Asked, refusalOf, signInRefusalOf } from "./refusals";
import { tlsFailure } from "./tls-failure";
import { createTransport, type ServerFailure } from "./transport";

const STEP_TIMEOUT_MS = 8_000;
/** More columns than any table of the server is likely to have, so no answer makes the package hold more. */
const MAX_COLUMNS = 10_000;

/** The version of the protocol the package speaks, and the only one it asks for. */
const SPOKEN = [1, 7, 0] as const;
const THIN_CLIENT = 2;
const OPERATION = Object.freeze({ sql: 2_004, next: 2_005 });

/** The head of a result with its first part. */
export interface StatementAnswer {
  readonly cursor: bigint;
  readonly columns: readonly string[];
  readonly part: Reader;
}

export interface StatementOptions {
  /** The rows of one part. */
  readonly partRows: number;
  /** Called once the whole statement is handed to the socket, and not before. */
  readonly sent?: () => void;
}

export interface Session {
  /** The node that answers. */
  readonly node: string;
  statement(sql: string, options: StatementOptions): Promise<StatementAnswer>;
  /** The next part of a result. */
  next(cursor: bigint): Promise<Reader>;
  /** Ends the connection; every call answers `reason` from then on. */
  end(reason: IgniteError): void;
}

function greeting({ signIn }: Pick<ConnectionOptions, "signIn">): Buffer {
  const message = new Writer().u8(1);
  for (const part of SPOKEN) message.i16(part);
  // One byte of no bit: the package asks for none of the server's features.
  message.u8(THIN_CLIENT).bytes(Buffer.alloc(1));
  if (signIn !== undefined) message.text(signIn.user).text(signIn.password);
  return message.message();
}

/** The node a welcome names, or the failure an answer states. */
function nodeOf(answer: Reader, { signIn, secretForms }: ConnectionOptions): string {
  if (!answer.flag()) {
    const version = [answer.i16(), answer.i16(), answer.i16()].join(".");
    const message = answer.text() ?? "";
    const failure = { status: answer.i32(), message };
    throw signInRefusalOf(failure, { version, spoken: SPOKEN.join("."), user: signIn?.user, secretForms });
  }
  if (answer.u8() !== TYPE.bytes) throw unreadable();
  answer.sized();
  if (answer.u8() !== TYPE.uuid) throw unreadable();
  const node = answer.uuid();
  answer.end();
  return node;
}

/** A statement as the server takes it; its number of rows and its time have no effect there, so neither is set. */
function statementRequest(sql: string, schema: string | undefined, partRows: number, id: bigint): Buffer {
  return new Writer()
    .i16(OPERATION.sql)
    .i64(id)
    .i32(0)
    .u8(0)
    .text(schema)
    .i32(partRows)
    .i32(-1)
    .text(sql)
    .i32(0)
    .u8(0)
    .flags(false, false, false, false, false, true)
    .i64(BigInt(0))
    .flags(true)
    .message();
}

/** Opens a connection, which `signal` ends while it is being opened; from then on `end` alone does. */
export async function openSession(
  options: ConnectionOptions,
  egress: SocketEgress | undefined,
  signal: AbortSignal,
): Promise<Session> {
  const { endpoint, schema, secretForms } = options;
  const transport = createTransport(await dial(endpoint, egress, signal));
  const onAbort = (): void => transport.end(stopped(signal));
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();

  /** Reads an answer; one that is not of the protocol ends the connection. */
  const read = <T>(work: () => T): T => {
    try {
      return work();
    } catch (error) {
      transport.end(error as IgniteError);
      throw error;
    }
  };

  const greet = async (): Promise<string> => {
    const silent = setTimeout(() => transport.end(connectionError(UNANSWERED)), STEP_TIMEOUT_MS);
    try {
      const answer = await transport.greet(greeting(options));
      return read(() => nodeOf(answer, options));
    } catch (error) {
      if (!(error instanceof ConnectionLostError)) throw error;
      const { cause } = error;
      if (cause !== undefined && isTlsFailureCode(cause) && endpoint.tls !== null) {
        throw tlsFailure(endpoint.display, cause, endpoint.tls.cert !== undefined);
      }
      throw connectionError(CLOSED_UNANSWERED);
    } finally {
      clearTimeout(silent);
    }
  };

  const answerTo = async (answer: Promise<Reader | ServerFailure>, asked: Partial<Asked> = {}): Promise<Reader> => {
    const got = await answer;
    if ("status" in got) throw refusalOf(got, { sql: "", schema, secretForms, ...asked });
    return got;
  };

  try {
    const node = await greet();
    return {
      node,
      async statement(sql, { partRows, sent }) {
        const answer = transport.ask((id) => statementRequest(sql, schema, partRows, id), sent);
        const part = await answerTo(answer, { sql });
        return read(() => {
          const cursor = part.i64();
          const count = part.count(1);
          if (count === 0 || count > MAX_COLUMNS) throw unreadable();
          const columns = Array.from({ length: count }, () => part.text() ?? "");
          return { cursor, columns, part };
        });
      },
      next: (cursor) => answerTo(transport.ask((id) => new Writer().i16(OPERATION.next).i64(id).i64(cursor).message())),
      end: (reason) => transport.end(reason),
    };
  } catch (error) {
    transport.end(error as IgniteError);
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
