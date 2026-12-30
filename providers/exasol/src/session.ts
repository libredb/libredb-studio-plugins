/**
 * One signed-in session: a socket, its WebSocket and one user. One request is out at a time, so the next message is its
 * answer; the request to end a statement alone goes beside one, and has no answer of its own. Nothing is sent twice.
 */
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { type Answer, type Members, partOf, readAnswer, type ResultHead, statementAnswer } from "./answers";
import type { StatementAnswer, Success } from "./answers";
import type { Cells } from "./cells";
import type { ConnectionOptions } from "./connection-options";
import { dial } from "./dial";
import {
  ConnectionLostError,
  connectionError,
  ExasolError,
  NOT_EXASOL,
  stopped,
  UNANSWERED,
  unreadable,
} from "./errors";
import { readFailureOf, refusalOf, type ServerFailure } from "./refusals";
import { signIn } from "./sign-in";
import { openWebSocket, type WebSocketOptions } from "./websocket";

const MIB = 1_048_576;
/** The most of one message while the sign-in lasts. */
const MAX_SIGN_IN_KIB = 64;
/**
 * The most of one message behind it. The server puts up to 64 MiB of values into an answer, and their quotes and
 * escapes stand beside them.
 */
const MAX_MESSAGE_MIB = 80;
/** What a part of a result is asked for with; the server ends a part behind the row that passes it. */
const FETCH_BYTES = 1_048_576;
const STEP_TIMEOUT_MS = 8_000;

/** Keeps a statement as it is sent: a script may otherwise rewrite each one before the server reads it. */
const NO_PREPROCESSOR = "ALTER SESSION SET SQL_PREPROCESSOR_SCRIPT=NULL";

/** What a session is opened for: statements that may write, those of a read-only connection, or the package's own. */
export type Purpose = "writes" | "reads" | "own";

/** How the session writes its values as text. */
export interface Formats {
  readonly numericCharacters: string;
  readonly datetimeFormat: string;
}

export interface Session {
  /** The server's release as the sign-in answered it, or an empty text. */
  readonly release: string;
  /** Empty texts on a session of the package's own. */
  readonly formats: Formats;
  /** Sends one statement whose result, where it has one, ends behind `maxRows` rows; 0 for all of them. */
  execute(sql: string, maxRows: number): Promise<StatementAnswer>;
  /** The rows of a result from the place `start` on, counted from 0: one at the least, as many as the server sends. */
  rowsFrom(head: ResultHead, start: number): Promise<Cells>;
  /** Asks the server to end the statement it works on, whose own answer says what came of it. */
  abort(): void;
  /** Ends the session; every call answers `reason` from then on. */
  end(reason: ExasolError): void;
}

function tooLarge(bytes: number): ExasolError {
  return new ExasolError(
    "query",
    `The server's answer has ${Math.ceil(bytes / MIB)} MB in one message, more than the ${MAX_MESSAGE_MIB} MB this package takes. Name fewer columns, cut long texts with SUBSTR, or use LIMIT.`,
  );
}

const WEB_SOCKET: Omit<WebSocketOptions, "request"> = {
  bounds: { headBytes: 16_384, headTimeoutMs: STEP_TIMEOUT_MS, messageBytes: MAX_SIGN_IN_KIB * 1_024 },
  failures: {
    refused: () => connectionError(NOT_EXASOL),
    silent: () => connectionError(UNANSWERED),
    unreadable,
    tooLarge: (bytes) => (bytes > MAX_MESSAGE_MIB * MIB ? tooLarge(bytes) : connectionError(NOT_EXASOL)),
    lost: () => new ConnectionLostError(),
  },
};

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

function formatsOf({ numericCharacters, datetimeFormat }: Members): Formats {
  return { numericCharacters: textOf(numericCharacters), datetimeFormat: textOf(datetimeFormat) };
}

/** Opens a session, which `signal` ends while it is being opened; from then on `end` alone does. */
export async function openSession(
  options: ConnectionOptions,
  purpose: Purpose,
  egress: SocketEgress | undefined,
  signal: AbortSignal,
): Promise<Session> {
  const { endpoint } = options;
  const socket = await dial(endpoint, egress, signal);
  const connection = openWebSocket(socket, {
    ...WEB_SOCKET,
    request: { host: endpoint.display, path: "/", userAgent: "LibreDB-Studio" },
  });
  const onAbort = (): void => connection.end(stopped(signal));
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();

  /** Ends the session with a message that is not the answer to what was asked: what follows cannot be placed. */
  const read = <T>(work: () => T): T => {
    try {
      return work();
    } catch (error) {
      connection.end(error as Error);
      throw error;
    }
  };
  const ask = async (request: Members): Promise<Answer> => {
    connection.text(JSON.stringify(request));
    const message = await connection.next();
    return read(() => readAnswer(message));
  };
  const asked = async (request: Members, refusal: (failure: ServerFailure) => ExasolError): Promise<Success> => {
    const answer = await ask(request);
    if ("failure" in answer) throw refusal(answer.failure);
    return answer;
  };

  let silent: ReturnType<typeof setTimeout> | undefined;
  try {
    await connection.ready;
    silent = setTimeout(() => connection.end(connectionError(UNANSWERED)), STEP_TIMEOUT_MS);
    const { release, encrypted } = await signIn(ask, { ...options, commits: purpose === "writes" });
    connection.takeUpTo(MAX_MESSAGE_MIB * MIB);
    const secretForms = [...options.secretForms, encrypted];
    const refused = (failure: ServerFailure): ExasolError => refusalOf(failure, secretForms);
    const execute = async (sqlText: string, resultSetMaxRows: number): Promise<StatementAnswer> => {
      const answer = await asked({ command: "execute", sqlText, attributes: { resultSetMaxRows } }, refused);
      return read(() => statementAnswer(answer));
    };
    if (purpose !== "writes") await execute(NO_PREPROCESSOR, 0);
    const attributes = purpose === "own" ? {} : (await asked({ command: "getAttributes" }, refused)).attributes;
    return {
      release,
      formats: formatsOf(attributes),
      execute,
      async rowsFrom({ handle, columns, rows }, start) {
        const answer = await asked(
          { command: "fetch", resultSetHandle: handle, startPosition: start, numBytes: FETCH_BYTES },
          (failure) => readFailureOf(failure, secretForms),
        );
        return read(() => partOf(answer, columns.length, rows - start));
      },
      abort: () => connection.text(JSON.stringify({ command: "abortQuery" })),
      end: (reason) => connection.end(reason),
    };
  } catch (error) {
    connection.end(error as Error);
    throw error;
  } finally {
    clearTimeout(silent);
    signal.removeEventListener("abort", onAbort);
  }
}
