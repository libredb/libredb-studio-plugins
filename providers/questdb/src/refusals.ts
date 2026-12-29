/**
 * What an answer that is an error becomes. QuestDB says what was wrong in one member, `error`, beside the statement it
 * was sent, which is never quoted. A refusal of the sign-in and of the host name is a plain text.
 */
import { errorOf, type ServerError } from "./answer";
import { asSentence, type FailureFacts, QuestdbError, type QuestdbErrorKind } from "./errors";
import { serverText } from "./server-text";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;
/** The longest one looked through for the password, which takes many times its size in memory. */
const MAX_READ_KIB = 64;
const TOO_LONG = `(the server's text is longer than ${MAX_READ_KIB} KiB and is not shown)`;

const SIGN_IN_ASKED = "The server asks for a user name and a password.";
const SIGN_IN_REFUSED =
  "The server refused the user name or the password. The user is http.user of server.conf, not the PostgreSQL user.";
const HOST_REFUSED =
  "The server does not answer to this host name, because it asks for no password. Use its IP address, or add the name to http.allowed.hosts in server.conf.";
const PAGE_REFUSED = "The server, or a proxy in front of it, refuses this with HTTP 403.";
const OVER_TIME = "The statement took longer than its time, and the server ended it.";
const CANCELLED = "Somebody cancelled the statement on the server.";
const CANCELS_DISABLED = "Query cancellation is disabled";
const WRITE_DENIED = /(?:^|, )Write permission denied$/;

/**
 * A text that is not the package's as a sentence quotes it: the one place each of them passes. A long one is not cut
 * before it is looked through, since the cut may leave a part of the password that no form matches.
 */
export function quotedText(text: string, secretForms: readonly string[]): string {
  return text.length > MAX_READ_KIB * 1_024 ? TOO_LONG : serverText(text, secretForms).slice(0, MAX_QUOTED);
}

/** Whether a plain text is a page, or repeats the address of the request, which holds the statement. */
const isPage = (text: string): boolean => /[<\n]|query=/i.test(text);

/** The failure an error of the server is thrown as, whatever the status it came with. */
export function failureOf(
  { words, at }: ServerError,
  secretForms: readonly string[],
  facts: FailureFacts = {},
): QuestdbError {
  const quoted = asSentence(quotedText(words, secretForms));
  if (words.startsWith("cancelled by user")) return new QuestdbError("cancelled", CANCELLED, facts);
  if (words.startsWith("timeout, query aborted")) return new QuestdbError("timeout", OVER_TIME, facts);
  if (WRITE_DENIED.test(words) || words === CANCELS_DISABLED) {
    return new QuestdbError("permission", `The server refuses to write: ${quoted}`, facts);
  }
  const kind: QuestdbErrorKind = facts.status !== undefined && facts.status >= 500 ? "database" : "query";
  return new QuestdbError(kind, quoted, { ...facts, at });
}

/** The failure of an answer whose status is no success; `body` is its JSON, or undefined for a plain `text`. */
export function refusalOf(
  { status, text, body }: { readonly status: number; readonly text: string; readonly body: unknown },
  secretForms: readonly string[],
): QuestdbError {
  const facts = { status, unsettled: status >= 500 };
  if (status === 401) {
    const sentence = secretForms.length === 0 ? SIGN_IN_ASKED : SIGN_IN_REFUSED;
    return new QuestdbError("authentication", sentence, facts);
  }
  const error = errorOf(body);
  if (error !== undefined) return failureOf(error, secretForms, facts);
  if (status === 403) {
    if (text.startsWith("host name rejected")) return new QuestdbError("config", HOST_REFUSED, facts);
    const reason = text.trim();
    if (reason === "" || isPage(reason)) return new QuestdbError("permission", PAGE_REFUSED, facts);
    const words = asSentence(quotedText(reason, secretForms));
    return new QuestdbError("permission", `The server refuses this: ${words}`, facts);
  }
  if (status >= 500) return new QuestdbError("database", "The server failed without a word.", facts);
  return new QuestdbError("connection", `The server answered HTTP ${status}. Check Host and Port.`, facts);
}
