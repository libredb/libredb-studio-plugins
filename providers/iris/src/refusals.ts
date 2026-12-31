/**
 * What an answer that is an error becomes. The API says what was wrong in the words of `errors[].error`; the number
 * behind `SQLCODE` in them decides the kind. An answer of the web server in front has no words of IRIS.
 */
import type { ServerError } from "./answer";
import { asSentence, type FailureFacts, IrisError, type IrisErrorKind } from "./errors";
import { withoutRowValues } from "./row-values";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;
/** The longest one looked through for the password, which takes many times its size in memory. */
const MAX_READ_KIB = 64;
const MAX_READ = MAX_READ_KIB * 1_024;
const TOO_LONG = `(the server's text is longer than ${MAX_READ_KIB} KiB and is not shown)`;

const SIGN_IN_REFUSED =
  "The server refused the sign-in. The user or the password is wrong, the password has to be changed first, or the account has no right to use this API: it needs the resource %Development, or %Development_IDE on 2026.3 and later.";
const PATH_REFUSED =
  "The server refuses this path to the account. A web application of your own needs an access rule for it.";
const NO_API =
  "Nothing answers at this path. The API may be switched off, as it is after a Locked Down installation, or it stands under another path: see Path prefix.";
export const NAMESPACE_REFUSED = "The account cannot use this namespace, or it does not exist. Check Namespace.";
const OVERLOADED =
  "The server takes no request now (HTTP 503). It may have reached the number of connections of its licence.";
const NO_ANSWER_IN_TIME =
  "The web server in front of IRIS ended the wait after its time limit, which is 60 seconds unless it was changed. An administrator can raise Server Response Timeout.";
const INTERRUPTED = "The server ended the statement, because somebody asked it to.";
const UNWRITABLE =
  "The API cannot write a value of this answer, such as a vector, NaN or an infinity. Write the column as text, as in %ODBCOUT(X).";
const NOT_ALLOWED_TO_WRITE = "The account has no right to write in this database.";

/**
 * A text that is not the package's as a sentence quotes it: the one place each of them passes. A long one is not cut
 * before it is looked through, since the cut may leave a part of the password that no form matches.
 */
export function quotedText(text: string, secretForms: readonly string[]): string {
  return text.length > MAX_READ ? TOO_LONG : serverText(text, secretForms).slice(0, MAX_QUOTED);
}

const HEAD = /^ERROR #(\d+): (?:SQLCODE: (-?\d+) Message:\s*)?/;

const PERMISSION: ReadonlySet<number> = new Set([-99, -417]);
const PROTECTED = "<PROTECT>";
/** Stands in the words of every number a stop may come back with. */
const STOPPED = "<EXTERNAL INTERRUPT>";
/** The API's number of an error of the server's code, which it meets when it reads the rows and writes them. */
const ANSWERING = 5_002;

/** The comment a run is found by, as the server repeats it where it quotes the statement. */
const MARK = /\/\*#TAG {1,3}studio-[0-9a-f]{16}-\d {1,3}\*\//g;

/** The failure an error of the server is thrown as. */
export function failureOf({ words, number }: ServerError, secretForms: readonly string[]): IrisError {
  const head = HEAD.exec(words);
  const sqlcode = head?.[2] === undefined ? undefined : Number(head[2]);
  const code = sqlcode ?? number ?? 0;
  const facts: FailureFacts = sqlcode === undefined && number === ANSWERING ? { code, answering: true } : { code };
  if (sqlcode === -456 || words.includes(STOPPED)) {
    return new IrisError("cancelled", INTERRUPTED, { ...facts, interrupted: true });
  }
  if (facts.answering === true && /<(?:VECTOR|ILLEGAL VALUE)>/.test(words)) {
    return new IrisError("query", UNWRITABLE, { ...facts, unwritable: true });
  }
  const own = words.slice(head?.[0].length ?? 0).replace(MARK, "");
  // One that is too long to be quoted is not looked through for values either.
  const said = quotedText(own.length > MAX_READ ? own : withoutRowValues(sqlcode, own), secretForms).trim();
  const named = sqlcode === undefined ? said : `${said.replace(/[.\s]+$/, "")} (SQLCODE ${sqlcode})`;
  const quoted = said === "" ? "The server refused the statement without a word." : asSentence(named);
  if (words.includes(PROTECTED)) {
    return new IrisError("permission", `${NOT_ALLOWED_TO_WRITE} ${quoted}`, facts);
  }
  return new IrisError(sqlcode !== undefined && PERMISSION.has(sqlcode) ? "permission" : "query", quoted, facts);
}

export interface RefusedAnswer {
  readonly status: number;
  /** The errors the API states, or undefined for an answer that is not the API's. */
  readonly errors: readonly ServerError[] | undefined;
  /** Whether the request was for the root of the API, and not for a statement. */
  readonly atRoot: boolean;
}

/** The failure of an answer whose status is no success. */
export function refusalOf({ status, errors, atRoot }: RefusedAnswer, secretForms: readonly string[]): IrisError {
  const refused = (kind: IrisErrorKind, sentence: string, facts: FailureFacts = {}): IrisError =>
    new IrisError(kind, sentence, facts);
  if (status === 401) return refused("authentication", SIGN_IN_REFUSED);
  const [first] = errors ?? [];
  if (first !== undefined) return failureOf(first, secretForms);
  if (status === 403) return refused("permission", PATH_REFUSED);
  if (status === 404) return atRoot ? refused("connection", NO_API) : refused("config", NAMESPACE_REFUSED);
  if (status === 503) return refused("database", OVERLOADED, { unsettled: true });
  if (status === 504) return refused("timeout", NO_ANSWER_IN_TIME, { unsettled: true, waitedOut: true });
  if (status >= 500) {
    return refused("database", `The server failed without a word (HTTP ${status}).`, { unsettled: true });
  }
  return refused("connection", `The server answered HTTP ${status}. Check Host, Port and Path prefix.`, {
    // A success without an answer, and the end of a wait, do not say what became of the request.
    unsettled: status < 300 || status === 408,
  });
}
