/**
 * What the server says of a request it refused, as the package's failure: the one place the server's own words enter a
 * sentence. They are classified as they came, and quoted only after `serverText` looked for the password in all of them.
 */
import { ENGINE_CODE_PATTERN, SQLSTATE_PATTERN } from "@libredb/provider-sdk/errors";
import { fromCesu } from "./cesu";
import { type AnswerPart, ByteReader } from "./codec";
import {
  authenticationError,
  configError,
  connectionError,
  type ErrorFacts,
  HanaError,
  NO_COMMON_METHOD,
  PASSWORD_CHANGE_NEEDED,
  READ_ONLY_REFUSED,
  SIGN_IN_FAILED,
  TLS_REQUIRED,
} from "./errors";
import { serverText } from "./server-text";

/** The most of the server's words one sentence holds. */
export const SERVER_TEXT_MAX_CHARACTERS = 4_000;
/** The most of the server's words that are read; the server writes up to 100 KB, with the statement's values in them. */
export const SERVER_TEXT_READ_BYTES = 64 * 1024;

export const CODE = Object.freeze({
  noDatabase: 2,
  signInFailed: 10,
  readOnly: 129,
  cancelled: 139,
  syntax: 257,
  noPrivilege: 258,
  noSchema: 362,
  noObject: 397,
  passwordChange: 414,
  timeout: 613,
  protocol: 1033,
  tlsRequired: 4321,
});

export interface ServerError {
  readonly code: number;
  /** Where the server places the fault, or a number below 1 where it does not. */
  readonly position: number;
  readonly level: number;
  readonly sqlState: string;
  /** Undefined where the server's text is longer than is read. */
  readonly message: string | undefined;
}

/** The first error of an error part. */
export function readServerError({ body }: AnswerPart): ServerError {
  const reader = new ByteReader(body);
  const [code, position, length] = [reader.i32(), reader.i32(), reader.i32()];
  const level = reader.u8();
  const sqlState = reader.take(5).toString("latin1");
  const words = reader.take(length);
  return {
    code,
    position,
    level,
    sqlState,
    message: words.length > SERVER_TEXT_READ_BYTES ? undefined : fromCesu(words),
  };
}

/** Every control character but the tab and the line feed. */
const CONTROLS = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(0x0b)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`,
  "g",
);

/** The server's words, ready to stand in a sentence or in an answer. */
export function quoted(words: string, forms: readonly string[]): string {
  // A part of a longer text could hold a part of the password that no form matches, so none of it is quoted.
  if (words.length > SERVER_TEXT_READ_BYTES) return "(the server's text was left out because it is longer than 64 KiB)";
  const safe = serverText(words, forms);
  if (safe !== words) return safe;
  const plain = words.replace(CONTROLS, "").trim();
  return plain.length > SERVER_TEXT_MAX_CHARACTERS ? `${plain.slice(0, SERVER_TEXT_MAX_CHARACTERS)}...` : plain;
}

/** The place the server's text ends with, which counts UTF-16 units of the statement. */
const PLACE = /: line \d{1,9} col \d{1,9} \(at pos (\d{1,9})\)$/;

/**
 * Where in `statement` the server places the fault, counted from 1. Its number says it only where its text ends with the
 * same number: elsewhere it counts within a routine or stands for nothing. A syntax error counts from 1, and every other
 * error from 0.
 */
function positionIn(statement: string, { code, position, message }: ServerError): number | undefined {
  const place = PLACE.exec(message ?? "")?.[1];
  if (place === undefined || Number(place) !== position) return undefined;
  const at = code === CODE.syntax ? position : position + 1;
  return at >= 1 && at <= statement.length ? at : undefined;
}

function factsOf({ code, sqlState }: ServerError): ErrorFacts {
  const engineCode = String(code);
  return {
    ...(ENGINE_CODE_PATTERN.test(engineCode) ? { engineCode } : {}),
    ...(SQLSTATE_PATTERN.test(sqlState) ? { sqlState } : {}),
  };
}

function sentenceOf({ code, message }: ServerError, forms: readonly string[]): string {
  if (message === undefined) {
    return `SAP HANA refused the statement with error ${code}. Its message is longer than Studio reads.`;
  }
  return quoted(message, forms) || `SAP HANA refused the statement with error ${code} and gave no reason.`;
}

/** What an error is read with. */
export interface FailureContext {
  readonly forms: readonly string[];
  /** The text that was sent, where one was, for the position. */
  readonly statement?: string | undefined;
  readonly readOnly: boolean;
}

/** The words of the server's refusal of a write in a read-only transaction. */
const ACCESS_MODE = "transaction's access mode from read-only to update";

/** The failure of a request on a connection that is signed in. */
export function serverFailure(error: ServerError, { forms, statement, readOnly }: FailureContext): HanaError {
  const facts = factsOf(error);
  switch (error.code) {
    case CODE.passwordChange:
      return authenticationError(PASSWORD_CHANGE_NEEDED, facts);
    case CODE.noPrivilege:
      return new HanaError("permission", sentenceOf(error, forms), facts);
    case CODE.cancelled:
      return new HanaError("cancelled", "The statement was cancelled on the server.", facts);
    case CODE.timeout:
      return new HanaError("timeout", sentenceOf(error, forms), facts);
    case CODE.readOnly:
      if (readOnly && error.message?.includes(ACCESS_MODE) === true) {
        return new HanaError("permission", READ_ONLY_REFUSED, facts);
      }
  }
  const position = statement === undefined ? undefined : positionIn(statement, error);
  return new HanaError("query", sentenceOf(error, forms), {
    ...facts,
    ...(position === undefined ? {} : { position }),
  });
}

/** The failure of a step of the sign-in. */
export function signInFailure(error: ServerError, forms: readonly string[]): HanaError {
  const facts = factsOf(error);
  switch (error.code) {
    case CODE.signInFailed:
      return authenticationError(SIGN_IN_FAILED, facts);
    case CODE.passwordChange:
      return authenticationError(PASSWORD_CHANGE_NEEDED, facts);
    case CODE.protocol:
      return authenticationError(NO_COMMON_METHOD, facts);
    case CODE.tlsRequired:
      return connectionError(TLS_REQUIRED);
    default:
      return new HanaError("connection", `The server opened no connection: ${sentenceOf(error, forms)}`, facts);
  }
}

export function databaseMissing(database: string): HanaError {
  return configError(`Database ${database} does not exist on this server, or it is stopped.`);
}

export function schemaMissing(schema: string): HanaError {
  return configError(`Schema ${schema} does not exist on this server, or this user may not see it.`);
}
