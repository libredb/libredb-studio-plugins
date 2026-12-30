/**
 * What an answer that is no success becomes, and what a statement that failed is thrown as. The server's text is quoted
 * only as `serverText` lets it through, and of a failure's words only what stands before the stack trace or the grammar
 * Dremio writes behind them.
 */
import { asSentence, DremioError, type FailureFacts } from "./errors";
import type { OperationName } from "./operations";
import { serverText } from "./server-text";

/** How much of a text of the server is read, and how much of it a sentence quotes. */
const MAX_READ = 65_536;
const MAX_QUOTED = 2_000;

export interface RefusalContext {
  readonly operation: OperationName;
  /** Whether the user typed the token the request carried. */
  readonly typedToken: boolean;
  readonly secretForms: readonly string[];
}

const NOT_DREMIO = "The server at this address did not answer as Dremio does. Check Host and Port.";
const answeredWith = (status: number): string => `The server answered with HTTP status ${status}. ${NOT_DREMIO}`;
const HEAD_TOO_LONG =
  "The server answered with HTTP status 431: the request is longer than it takes, as it is with a long token. Check the token, and Host and Port.";
const LOGIN_REFUSED = "Dremio refused the user or the password. A user of a single sign-on needs an access token.";
const TOKEN_REFUSED =
  "Dremio refused the token. It may be wrong or expired, or personal access tokens are switched off on this server.";
const LOGIN_ENDED = "Dremio refused the login of this connection. Connect again.";
const NO_USER = "This Dremio server has no user yet. Open its console once and make the first one.";
const TOO_LONG_AN_ADDRESS =
  "The address of this object, with the token sent beside it, is longer than Dremio takes, so it is not opened here. Use it in the editor.";
const NO_JOB = "Dremio no longer holds this job. It keeps results for one day.";
const OTHER_NAME =
  "The server's certificate does not hold the name in Host. Use the name the certificate was made for.";
const BUSY = "Dremio takes no more requests at the moment.";
const LOOK_AT_JOBS = "The statement may have been started. Look at Jobs in Dremio before you run it again.";
const MAY_HAVE_STARTED = `Dremio answered that it is not available. ${LOOK_AT_JOBS}`;

type Json = Readonly<Record<string, unknown>>;
const objectOf = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;

/** The failure for an answer Dremio does not write. The server may have done what it was asked all the same. */
export function notDremio(): DremioError {
  return new DremioError("connection", NOT_DREMIO, { unsettled: true });
}

/** A server's text as a sentence may hold it. */
export function quoted(text: string, secretForms: readonly string[]): string {
  return serverText(text.slice(0, MAX_READ), secretForms).slice(0, MAX_QUOTED);
}

/** What stands before the stack trace, or before the list of all that could have stood there, in the words of a failure. */
function reasonOf(message: string): string {
  const read = message.slice(0, MAX_READ);
  const end = read.search(/\r?\n[ \t]*\r?\n|^[ \t]*Was expecting one of:/m);
  return (end === -1 ? read : read.slice(0, end)).trim();
}

/** The words of a failure with the id a server's administrator finds it by, or undefined where there are none. */
function wordsOf(message: unknown, secretForms: readonly string[]): string | undefined {
  if (typeof message !== "string") return undefined;
  const reason = reasonOf(message);
  if (reason === "") return undefined;
  const id = /\[Error Id: ([0-9a-f-]{8,64})\b/i.exec(message.slice(0, MAX_READ))?.[1];
  const words = quoted(reason, secretForms);
  return id === undefined || words.includes(id) ? words : `${words}\n[Error Id: ${id}]`;
}

/** The failure an answer with a status that is no success is thrown as; `body` is its JSON, or undefined for none. */
export function refusalOf(status: number, body: unknown, context: RefusalContext): DremioError {
  const { operation, typedToken, secretForms } = context;
  const { errorMessage, moreInfo, message } = objectOf(body) ?? {};
  const own = wordsOf(errorMessage, secretForms);
  const words = own ?? wordsOf(moreInfo, secretForms);
  const refusal = (kind: DremioError["kind"], sentence: string, facts: FailureFacts = {}) =>
    new DremioError(kind, sentence, { status, ...facts });
  // What stands before Dremio can have passed a start on and answered in its own way.
  const notOfDremio = (sentence: string) =>
    operation === "start" ? refusal("connection", `${sentence} ${LOOK_AT_JOBS}`) : refusal("connection", sentence);

  if (status === 401) {
    if (operation === "login") return refusal("authentication", LOGIN_REFUSED);
    return refusal("authentication", typedToken ? TOKEN_REFUSED : LOGIN_ENDED);
  }
  if (status === 403) {
    if (typeof errorMessage === "string" && /No User Available/i.test(errorMessage.slice(0, MAX_READ))) {
      return refusal("authentication", NO_USER);
    }
    // Without a reason of Dremio's it can be of what stands before it, which can have passed the start on.
    if (operation === "start" && words === undefined) return notOfDremio(answeredWith(status));
    return refusal("permission", words ?? "Dremio does not allow this user what was asked for.");
  }
  if (status === 404) {
    if (operation === "job" || operation === "results" || operation === "cancel") return refusal("query", NO_JOB);
    if (operation === "entry" && words !== undefined) return refusal("query", words);
    return notOfDremio(NOT_DREMIO);
  }
  // The path is bounded before it is sent, but what goes with it, such as a long token, counts as well.
  if (operation === "entry" && (status === 414 || status === 431)) return refusal("query", TOO_LONG_AN_ADDRESS);
  if (status === 429) {
    return refusal("query", `${BUSY} ${operation === "start" ? "Nothing was run." : "Wait a little."}`, {
      passing: true,
    });
  }
  if (status >= 500) {
    const facts = { unsettled: true, passing: true };
    if (operation === "start") return refusal("connection", MAY_HAVE_STARTED, facts);
    return refusal("connection", `Dremio could not answer: ${asSentence(words ?? `HTTP status ${status}`)}`.trim(), {
      ...facts,
      ...(own === undefined ? {} : { inItsWords: true }),
    });
  }
  if (typeof message === "string" && message.trim() === "Host does not match SNI") {
    return refusal("connection", OTHER_NAME);
  }
  if (words === undefined) return notOfDremio(status === 431 ? HEAD_TOO_LONG : answeredWith(status));
  return refusal("query", words);
}

/** Where `words` place a fault in `statement`, counted from 1, or undefined where that is not a place in it. */
function positionIn(statement: string, words: string): number | undefined {
  const [, line, column] = /\bline (\d{1,7}), column (\d{1,7})\b/.exec(words) ?? [];
  if (line === undefined || Number(line) === 0 || Number(column) === 0) return undefined;
  const lineEnds = /\r\n?|\n/g;
  for (let left = Number(line) - 1; left > 0; left -= 1) if (lineEnds.exec(statement) === null) return undefined;
  const position = lineEnds.lastIndex + Number(column);
  return position <= statement.length ? position : undefined;
}

/** What a statement that failed is thrown as; `statement` is the text that was sent. */
export function failedStatement(message: unknown, statement: string, secretForms: readonly string[]): DremioError {
  const words = wordsOf(message, secretForms);
  if (words === undefined) return new DremioError("query", "The statement failed, and Dremio stated no reason.");
  if (/^PERMISSION ERROR\b/.test(words)) return new DremioError("permission", words);
  const position = positionIn(statement, words);
  return new DremioError("query", words, position === undefined ? {} : { position });
}
