/**
 * What an answer that is an error becomes. The server says what was wrong with a code and in words; a proxy in front of
 * it answers with a status alone, so what a status says by itself is read before the form of the answer.
 */
import { errorOf, type ServerError } from "./answer";
import { asSentence, type FailureFacts, GreptimedbError, notGreptimedb } from "./errors";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;
/** The longest one looked through for the password, which takes many times its size in memory. */
const MAX_READ_KIB = 64;
const TOO_LONG = `(the server's text is longer than ${MAX_READ_KIB} KiB and is not shown)`;

const SIGN_IN_ASKED = "The server asks for a user name and a password.";
const SIGN_IN_REFUSED = "The server refused the user name or the password.";
const NOT_ALLOWED = "The server does not allow this for the user of the connection";
const NO_DATABASE =
  "The server has no database of this name. A name with a hyphen is written with its catalog, greptime-my-db.";
const NO_REASON =
  "The server failed and gives no reason. A result with an INTERVAL of days or months ends this way: cast it to STRING.";
const OVER_TIME = "The server ended the statement at its own time limit.";
const TOO_LARGE = "The server takes no request of this size.";
const NO_ROOM = "The server has no room for this statement now";
const PART_AWAY = "A part of the server does not answer";
const NO_WORD = "The server failed without a word.";

/** The code of a database that is not there. */
export const DATABASE_NOT_FOUND = 4004;
/** The code of a table that is not there. */
const TABLE_NOT_FOUND = 4001;

const SIGN_IN_CODES = new Set([7000, 7001, 7002, 7003, 7004]);
const PERMISSION_CODES = new Set([7005, 7006]);
const TIME_CODES = new Set([1005, 1008]);
const NO_ROOM_CODES = new Set([6001]);
const AWAY_CODES = new Set([1007, 1009, 4008, 4009, 4010, 5000]);

/**
 * A text that is not the package's as a sentence quotes it: the one place each of them passes. A long one is not cut
 * before it is looked through, since the cut may leave a part of the password that no form matches.
 */
export function quotedText(text: string, secretForms: readonly string[]): string {
  return text.length > MAX_READ_KIB * 1_024 ? TOO_LONG : serverText(text, secretForms).slice(0, MAX_QUOTED);
}

const PLACE = /\bat Line: (\d{1,9}), Column: (\d{1,9})\b/;

/** Where in the text it was sent the server says that the fault is. */
function placeOf(words: string): FailureFacts["place"] {
  const found = words.length > MAX_READ_KIB * 1_024 ? null : PLACE.exec(words);
  return found === null ? undefined : [Number(found[1]), Number(found[2])];
}

/** What a status says whatever stands in the answer, for a server and for a proxy in front of it. */
function byStatus(status: number, code: number | undefined, isSignedIn: boolean, facts: FailureFacts) {
  if (status === 401 || SIGN_IN_CODES.has(code ?? 0)) {
    return new GreptimedbError("authentication", isSignedIn ? SIGN_IN_REFUSED : SIGN_IN_ASKED, facts);
  }
  if (status === 408 || status === 504 || TIME_CODES.has(code ?? 0)) {
    return new GreptimedbError("timeout", OVER_TIME, { ...facts, unsettled: true });
  }
  return status === 413 ? new GreptimedbError("query", TOO_LARGE, facts) : undefined;
}

/** What the server's own words say. */
function byWords({ code, words }: ServerError, secretForms: readonly string[], facts: FailureFacts): GreptimedbError {
  const quoted = asSentence(quotedText(words, secretForms));
  const { status = 0 } = facts;
  if (status === 403 || PERMISSION_CODES.has(code)) {
    return new GreptimedbError("permission", `${NOT_ALLOWED}: ${quoted}`, facts);
  }
  if (code === DATABASE_NOT_FOUND) return new GreptimedbError("query", NO_DATABASE, facts);
  if (code === 1003 && /^Internal error: 1003\s*$/.test(words)) return new GreptimedbError("query", NO_REASON, facts);
  if (status === 429 || NO_ROOM_CODES.has(code)) return new GreptimedbError("database", `${NO_ROOM}: ${quoted}`, facts);
  if (status === 503 || AWAY_CODES.has(code)) return new GreptimedbError("database", `${PART_AWAY}: ${quoted}`, facts);
  if (status >= 500) return new GreptimedbError("database", words.trim() === "" ? NO_WORD : quoted, facts);
  return new GreptimedbError("query", quoted, { ...facts, place: placeOf(words) });
}

/** The failure of an answer that is no success; `body` is its JSON, or undefined where it is none. */
export function refusalOf(
  { status, body }: { readonly status: number; readonly body: unknown },
  secretForms: readonly string[],
): GreptimedbError {
  const error = errorOf(body);
  const facts = { status, code: error?.code, unsettled: status >= 500 };
  const known = byStatus(status, error?.code, secretForms.length > 0, facts);
  if (known !== undefined) return known;
  if (error !== undefined) return byWords(error, secretForms, facts);
  if (status === 403) return new GreptimedbError("permission", `${NOT_ALLOWED}.`, facts);
  if (status >= 500) return new GreptimedbError("database", NO_WORD, facts);
  if (status === 404) return notGreptimedb();
  return new GreptimedbError("connection", `The server answered HTTP ${status}. Check Host and Port.`, facts);
}
