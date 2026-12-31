/**
 * What an answer with a code becomes. IoTDB says what was wrong in a code and a sentence: the code decides the kind of
 * the failure, and the sentence is quoted only as `serverText` lets it through.
 */
import { connectionError, IotdbError, type IotdbErrorKind, NOT_IOTDB, type Place } from "./errors";
import { withoutMarks } from "./mark";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";
import type { ThriftException } from "./thrift";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;
/** The longest one looked through for the password, which takes many times its size in memory. */
const MAX_READ_KIB = 64;
const TOO_LONG = `(the server's text is longer than ${MAX_READ_KIB} KiB and is not shown)`;

/** The codes the package asks for by name, as the server's `TSStatusCode` has them. */
export const CODE = Object.freeze({
  unknownDialect: 205,
  readOnly: 600,
  metadata: 507,
  parse: 700,
  semantic: 701,
  noSuchQuery: 714,
  killed: 715,
  timedOut: 720,
  mayNot: 803,
});
/** What a user name or a password is refused with at the sign-in. */
const SIGN_IN_REFUSED: ReadonlySet<number> = new Set([800, 801, 804]);
const LOCKED = 822;
/** The codes the 1.3 line answers a statement with whose time is over, and the words it does so in. */
const TIMED_OUT_BY_WORD: ReadonlySet<number> = new Set([301, 305]);
const TIMED_OUT = /DriverTask [\w.]{1,100} is aborted by timeout/;
/** Thrift's number for a server that failed inside a call it knows. */
const INTERNAL_ERROR = 6;

export const STORED = "Rows it stored stay.";

/** An answer of the server that is no success. */
export interface ServerFailure {
  readonly code: number;
  readonly message: string;
}

/**
 * The server's words as a sentence quotes them. A long text is not cut before it is looked through, since the cut may
 * leave a part of the password that no form matches.
 */
function wordsOf(message: string, secretForms: readonly string[]): string {
  const text =
    message.length > MAX_READ_KIB * 1_024
      ? TOO_LONG
      : withoutMarks(serverText(message, secretForms)).slice(0, MAX_QUOTED);
  return shownSentence(text.trim() === "" ? "The server refused it without a word" : text);
}

const quoted = ({ code, message }: ServerFailure, secretForms: readonly string[]): string =>
  `${wordsOf(message, secretForms)} (code ${code})`;

/** Whether the server ended the statement because its time was over. */
function isTimedOut({ code, message }: ServerFailure): boolean {
  return code === CODE.timedOut || (TIMED_OUT_BY_WORD.has(code) && TIMED_OUT.test(message));
}

const PLACE = /\bline (\d{1,7}):(\d{1,7})[: ]/;

/** Where the server could not read a text, which stands in front of what it repeats of it. */
function placeOf({ code, message }: ServerFailure): Place | undefined {
  const [, line, column] = (code === CODE.parse && PLACE.exec(message.slice(0, 256))) || [];
  return line === undefined ? undefined : { line: Number(line), column: Number(column) };
}

/** The failure of a statement, whose time is told as over under one code whatever the server's was. */
export function refusalOf(failure: ServerFailure, secretForms: readonly string[]): IotdbError {
  const { code } = failure;
  const told = (kind: IotdbErrorKind, sentence: string, as = code) => new IotdbError(kind, sentence, as);
  if (isTimedOut(failure)) {
    return told("timeout", "The statement took longer than its time, and the server ended it.", CODE.timedOut);
  }
  switch (code) {
    case CODE.killed:
      return told("cancelled", "Somebody ended the statement on the server.");
    case CODE.readOnly:
      return told("query", "The server is read-only at the moment, so it takes no write.");
    case CODE.mayNot:
      return told("permission", quoted(failure, secretForms));
    default:
      return new IotdbError("query", quoted(failure, secretForms), code, placeOf(failure));
  }
}

/** The failure of a sign-in. */
export function signInRefusalOf(failure: ServerFailure, secretForms: readonly string[]): IotdbError {
  const { code } = failure;
  if (SIGN_IN_REFUSED.has(code)) {
    return new IotdbError("authentication", "The server refused the user name or the password.", code);
  }
  if (code === LOCKED) {
    return new IotdbError("authentication", "The server has locked this user after failed sign-ins.", code);
  }
  if (code === CODE.unknownDialect) return noTableModel(undefined);
  return new IotdbError("connection", quoted(failure, secretForms), code);
}

/** The refusal of a server that has the tree model alone. */
export function noTableModel(version: string | undefined): IotdbError {
  const server = version === undefined ? "This server is an older IoTDB" : `This server is IoTDB ${version}`;
  return new IotdbError("config", `${server}, which has no table model. Use the connection type Apache IoTDB.`);
}

/** An answer of the protocol's own that a call failed. */
export function exceptionOf({ text }: ThriftException, secretForms: readonly string[]): IotdbError {
  return new IotdbError("query", `The server could not carry out the call: ${wordsOf(text, secretForms)}`);
}

/** The same of the sign-in: a service that does not know the call is no IoTDB, and a zone it does not know fails it. */
export function signInExceptionOf({ number }: ThriftException, timezone: string): IotdbError {
  if (number !== INTERNAL_ERROR || timezone === "UTC") return connectionError(NOT_IOTDB);
  return new IotdbError(
    "config",
    `The server opened no session in the time zone ${timezone}. It may not know it: take its full name in the tz database, such as Europe/Rome.`,
  );
}
