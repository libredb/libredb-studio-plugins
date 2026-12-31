/**
 * What an answer with a code becomes. Exasol says what was wrong in an SQL code and a sentence: the code alone decides
 * the kind of the failure, but for a sign-in, and the sentence is quoted only as `wordsOf` lets it through.
 */
import { ExasolError, type ExasolErrorKind, type Place } from "./errors";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";

/** The longest text of the server a sentence quotes. */
const MAX_QUOTED = 2_000;
/** The longest one looked through for the password, which takes many times its size in memory. */
const MAX_READ_KIB = 64;
const TOO_LONG = `(the server's text is longer than ${MAX_READ_KIB} KiB and is not shown)`;

/** The code of a statement that took longer than the server lets one take. */
const TIME_LIMIT = "R0001";
/** The code of a statement the server ended because it was asked to. */
export const ENDED = "R0003";
const SESSION_ENDED = "R0004";
const RESULT_CLOSED = "34000";
const SIGN_IN = "08004";

/** What stands in front of the server's own words, by its code or by the first letters of it. */
const LEADS: readonly (readonly [codes: string, kind: ExasolErrorKind, lead: string])[] = [
  ["42500", "permission", "This user may not do that."],
  ["42636", "query", "The other side of the IMPORT or EXPORT did not answer."],
  ["42", "query", "The statement cannot be read, or it names something that is not there."],
  ["22", "query", "A value does not fit."],
  ["27", "query", "A key or a NOT NULL does not allow it."],
  ["23", "query", "A key or a NOT NULL does not allow it."],
  [
    "40",
    "query",
    "Another transaction changed the same table, and the server undid this one. Run the statement again.",
  ],
  ["04000", "query", "This is not possible here."],
  ["0A000", "query", "The server does not support this."],
  ["43100", "query", "The pre-processor script of this session failed."],
  [TIME_LIMIT, "timeout", "The time limit the administrator set for a statement was over."],
  [ENDED, "cancelled", "Somebody ended the statement on the server."],
  [SESSION_ENDED, "connection", "The session was ended by an administrator."],
  [RESULT_CLOSED, "connection", "The server closed this result. Run the statement again."],
  ["", "query", "The server refused the statement."],
];

/** An answer of the server that is no success. */
export interface ServerFailure {
  readonly code: string;
  readonly text: string;
}

/** The first letters of the codes of a script's failure, whose text counts lines in the script and not in the statement. */
const IN_SCRIPT = "43";
const PLACE = /\[line (\d{1,9}), column (\d{1,9})\]/;

function placeOf({ code, text }: ServerFailure): Place | undefined {
  if (code.startsWith(IN_SCRIPT)) return undefined;
  const [, line, column] = PLACE.exec(text.slice(0, MAX_READ_KIB * 1_024)) ?? [];
  return line === undefined || Number(line) === 0 || Number(column) === 0
    ? undefined
    : { line: Number(line), column: Number(column) };
}

/**
 * What an apostrophe may be in the server's text: a part of an object's name in quotes, which stays; one in a word such
 * as "doesn't"; the quotes of one sign, which a syntax error names; and else those of a value, up to the last one.
 */
const APOSTROPHES =
  /(?<=\b(?:object|script|function|schema|table|view|column|user|role|connection) |\.)"(?:[^"]|"")*"|\b[a-z]+n't |'([^\w\s'])'|'[\s\S]*'|'[\s\S]*/g;

/**
 * The server's text without the session's number and without what it repeats of the statement: a value may stand
 * between quotes, with quotes of its own in it, behind "Value:" or "Format:", or as a number behind "value". A quoted
 * sign, as a syntax error names it, stays.
 */
function withoutValues(text: string): string {
  return text
    .replace(/ \(Session: \d+\)$/, "")
    .replace(/[;,]? ?\b(?:Value|Format): [\s\S]*/, "")
    .replace(APOSTROPHES, (found, sign?: string) => (found.startsWith("'") ? (sign ?? "...") : found))
    .replace(/\bvalue -?[\d.][\d.eE+-]*/g, "value ...");
}

/**
 * The server's words as a sentence quotes them. A long text is not cut before it is looked through for the password,
 * since the cut may leave a part of it that no form matches; and it is looked through before anything is taken out.
 */
function wordsOf({ text }: ServerFailure, secretForms: readonly string[]): string {
  if (text.length > MAX_READ_KIB * 1_024) return TOO_LONG;
  const read = serverText(text, secretForms);
  return read === text ? withoutValues(text).slice(0, MAX_QUOTED) : read;
}

function told(lead: string, failure: ServerFailure, secretForms: readonly string[]): string {
  const words = wordsOf(failure, secretForms);
  return shownSentence(`${lead}${words === "" ? "" : ` The server said: ${words}`} (code ${failure.code})`);
}

/** The failure of a statement. */
export function refusalOf(failure: ServerFailure, secretForms: readonly string[]): ExasolError {
  const { code } = failure;
  const [, kind, lead] = LEADS.find(([codes]) => code.startsWith(codes))!;
  return new ExasolError(kind, told(lead, failure, secretForms), code, placeOf(failure));
}

/** The failure of a sign-in, whose one code has several reasons. */
export function signInRefusalOf(
  failure: ServerFailure,
  { schema, secretForms }: { readonly schema: string | undefined; readonly secretForms: readonly string[] },
): ExasolError {
  const { code, text } = failure;
  if (code !== SIGN_IN) {
    const refusal = refusalOf(failure, secretForms);
    return refusal.kind === "query" ? new ExasolError("connection", refusal.message, code) : refusal;
  }
  if (text.includes("authentication failed")) {
    return new ExasolError("authentication", "The server refused the user name or the password.", code);
  }
  if (schema !== undefined && /\bschema\b[\s\S]*\bnot found\b/.test(text.slice(0, MAX_QUOTED))) {
    return new ExasolError(
      "config",
      shownSentence(`The schema ${schema} does not exist, or this user may not see it.`),
      code,
    );
  }
  return new ExasolError("connection", told("The server refused the sign-in.", failure, secretForms), code);
}

/** The failure of a result that ended before its last row. */
export function readFailureOf(failure: ServerFailure, secretForms: readonly string[]): ExasolError {
  if ([TIME_LIMIT, ENDED, SESSION_ENDED, RESULT_CLOSED].includes(failure.code)) return refusalOf(failure, secretForms);
  return new ExasolError(
    "connection",
    told("The server could not read the result to its end, so the rows shown are not all.", failure, secretForms),
    failure.code,
  );
}
