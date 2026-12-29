/**
 * What an answer with a code becomes. TDengine says what was wrong in a code and a sentence: the code alone decides the
 * kind of the failure, and the sentence is quoted only as `serverText` lets it through.
 */
import { TdengineError, type TdengineErrorKind } from "./errors";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;
/** The longest one looked through for the password, which takes many times its size in memory. */
const MAX_READ_KIB = 64;
const TOO_LONG = `(the server's text is longer than ${MAX_READ_KIB} KiB and is not shown)`;

/** The codes the package asks for by name. */
export const CODE = Object.freeze({
  killed: 557,
  tooLong: 537,
  mayNot: 771,
  noConnection: 782,
  mayNotOrMissing: 9796,
});

const SIGN_IN_REFUSED = "The server refused the user name or the password.";
const NO_DATABASE = "No database is chosen. Write database.table, or set Database in the connection.";
const MAY_NOT_OR_MISSING = "This user may not read it, or it does not exist.";
const TOO_LONG_STATEMENT = "This statement is longer than the server takes.";
const ENDED = "Somebody ended the statement on the server.";
const SETTINGS_REFUSE = "The server's settings refuse this statement (rejectQuerySqlRegex).";

/** The failures told in the package's own words. */
const OWN_WORDS: ReadonlyMap<number, readonly [TdengineErrorKind, string]> = new Map([
  [855, ["authentication", SIGN_IN_REFUSED]],
  [849, ["authentication", SIGN_IN_REFUSED]],
  [574, ["authentication", SIGN_IN_REFUSED]],
  [9750, ["query", NO_DATABASE]],
  [CODE.mayNotOrMissing, ["permission", MAY_NOT_OR_MISSING]],
  [CODE.tooLong, ["query", TOO_LONG_STATEMENT]],
  [CODE.killed, ["cancelled", ENDED]],
  [65_533, ["permission", SETTINGS_REFUSE]],
] as const);

/** The codes whose words are the server's and whose kind is not `query`. */
const PERMISSION: ReadonlySet<number> = new Set([CODE.mayNot, 9953]);

/** An answer of the server that is no success. */
export interface ServerFailure {
  readonly code: number;
  readonly message: string;
}

/**
 * The server's words as a sentence quotes them, with its code. A long text is not cut before it is looked through,
 * since the cut may leave a part of the password that no form matches.
 */
function wordsOf({ code, message }: ServerFailure, secretForms: readonly string[]): string {
  const text = message.length > MAX_READ_KIB * 1_024 ? TOO_LONG : serverText(message, secretForms).slice(0, MAX_QUOTED);
  return shownSentence(`${text === "" ? "The server refused it without a word" : text} (code ${code})`);
}

/** The failure of a statement. */
export function refusalOf(failure: ServerFailure, secretForms: readonly string[]): TdengineError {
  const own = OWN_WORDS.get(failure.code);
  if (own !== undefined) return new TdengineError(own[0], own[1], failure.code);
  const kind = PERMISSION.has(failure.code) ? "permission" : "query";
  return new TdengineError(kind, wordsOf(failure, secretForms), failure.code);
}

/** The failure of a sign-in, which names the connection's own fields. */
export function signInRefusalOf(
  failure: ServerFailure,
  {
    database,
    timezone,
    secretForms,
  }: {
    readonly database: string | undefined;
    readonly timezone: string;
    readonly secretForms: readonly string[];
  },
): TdengineError {
  const { code } = failure;
  if (database !== undefined && (code === 904 || code === 9750)) {
    return new TdengineError("config", shownSentence(`The database ${database} does not exist.`), code);
  }
  if (code === 9906) return unknownZone(timezone);
  const refusal = refusalOf(failure, secretForms);
  return refusal.kind === "query" ? new TdengineError("connection", refusal.message, code) : refusal;
}

/** The refusal of a zone the server does not have. */
export function unknownZone(timezone: string): TdengineError {
  return new TdengineError(
    "config",
    `The server does not know the time zone ${timezone}. Take its full name in the tz database, such as Europe/Rome.`,
  );
}

/** The failure of a result that ended before its last row. */
export function readFailureOf(failure: ServerFailure, secretForms: readonly string[]): TdengineError {
  const { code } = failure;
  if (code === CODE.killed) return refusalOf(failure, secretForms);
  return new TdengineError(
    "connection",
    `The server could not read the result to its end, so the rows shown are not all: ${wordsOf(failure, secretForms)}`,
    code,
  );
}
