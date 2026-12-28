/**
 * What a server says of a call or a statement that failed, as the package's failure: the one place a server's own
 * words enter a sentence. They are classified as they came, and quoted only after `serverText` looked for the
 * connection's secret in all of them.
 *
 * Hive and Kyuubi put Java around the reason, and Impala the statement's id. What is around it is cut, so a sentence
 * starts with the reason itself.
 */
import { ENGINE_CODE_PATTERN, SQLSTATE_PATTERN } from "@libredb/provider-sdk/errors";
import { configError, HiveError, SessionGoneError } from "./errors";
import { serverText } from "./server-text";
import type { ServerStatus } from "./thrift/messages";

/** The most of a server's words one sentence holds. */
export const SERVER_TEXT_MAX_CHARACTERS = 4_000;
/** The most of a server's words that are looked through for the secret, which undoes escapes over several levels. */
export const SERVER_TEXT_READ_CHARACTERS = 1024 * 1024;
/** The most of a server's words that are read for what they mean. */
const READ_CHARACTERS = 64 * 1024;
const LEFT_OUT = "(the server's text was left out because it is longer than 1 MiB)";

const JAVA_CLASSES = /^(?:(?:[A-Za-z_$][\w$]*\.)+[A-Za-z_$][\w$]*: |Error operating \w+: )+/;
const HIVE_FRONT = /^Error while (?:compiling|processing) statement: (?:FAILED: )?/;
const HIVE_END = /; Query ID: \S+\s*$/;
const IMPALA_FRONT = /^Query [0-9a-f]+:[0-9a-f]+ failed:\n/;
/** The space in front of `at` takes no line feed, or a text of line feeds would be read over again from each of them. */
const JAVA_TRACE = /\n[^\S\n]+at [\w$.]+[.(]/;
const CAUSE = "\nCaused by: ";
/** Every control character but the tab and the line feed. */
const CONTROLS = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(0x0b)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`,
  "g",
);

const SESSION_GONE = /^Invalid (?:SessionHandle|session id)\b/;
const NO_PERMISSION =
  /^(?:[\w$.]+: )*(?:[\w$.]*(?:AccessControlException|AuthorizationException)\b|Permission denied: )/;

/** The reason alone, without what the three products put around it. */
function reasonOf(words: string): string {
  const reason = words.replace(IMPALA_FRONT, "").replace(HIVE_FRONT, "").replace(HIVE_END, "");
  const trace = reason.search(JAVA_TRACE);
  return trace === -1 ? reason : reason.slice(0, trace);
}

/** The last cause a Java trace names, which is what went wrong at the bottom. */
function causeIn(words: string): string | undefined {
  const at = words.search(JAVA_TRACE) === -1 ? -1 : words.lastIndexOf(CAUSE);
  if (at === -1) return undefined;
  const cause = words.slice(at + CAUSE.length);
  const trace = cause.search(JAVA_TRACE);
  return (trace === -1 ? cause : cause.slice(0, trace)).replace(JAVA_CLASSES, "").trim();
}

/** A server's words, ready to stand in a sentence or in an answer. */
export function quoted(words: string, forms: readonly string[]): string {
  // A part of a longer text could hold a part of the secret that no form matches, so none of it is quoted.
  if (words.length > SERVER_TEXT_READ_CHARACTERS) return LEFT_OUT;
  const safe = serverText(words, forms);
  if (safe !== words) return safe;
  const read = words.slice(0, READ_CHARACTERS);
  const top = reasonOf(read).replace(JAVA_CLASSES, "").trim();
  const cause = causeIn(read);
  const reason = (cause === undefined || top.includes(cause) ? top : `${top}\nCaused by: ${cause}`).replace(
    CONTROLS,
    "",
  );
  return reason.length > SERVER_TEXT_MAX_CHARACTERS ? `${reason.slice(0, SERVER_TEXT_MAX_CHARACTERS)}...` : reason;
}

/**
 * Where in `statement` the server places the fault, counted from 1. Each product's own form is read, at the place that
 * product writes it, since the rest of its words can quote the statement.
 */
function positionIn(statement: string, reason: string): number | undefined {
  const impala = /^ParseException: Syntax error in line (\d+):\n(.*)\n( *)\^/.exec(reason);
  if (impala !== null) {
    const [, line, printed, before] = impala;
    // A long line is printed in part, and then the caret says nothing of its column.
    return lineAt(statement, Number(line))?.text === printed
      ? placeAt(statement, Number(line), before?.length ?? 0)
      : undefined;
  }
  const found =
    /^\w+ (?:\[Error \d+\]: )?line (\d+):(\d+) /i.exec(reason) ??
    /\(line (\d+), pos (\d+)\)\n\n== SQL ==/.exec(reason) ??
    /; line (\d+) pos (\d+)(?:;?\n|;?$)/.exec(reason);
  return found === null ? undefined : placeAt(statement, Number(found[1]), Number(found[2]));
}

function lineAt(statement: string, line: number): { readonly start: number; readonly text: string } | undefined {
  let start = 0;
  for (let left = line - 1; left > 0; left--) {
    const end = statement.indexOf("\n", start);
    if (end === -1) return undefined;
    start = end + 1;
  }
  const end = statement.indexOf("\n", start);
  return { start, text: statement.slice(start, end === -1 ? undefined : end) };
}

function placeAt(statement: string, line: number, column: number): number | undefined {
  const at = line < 1 ? undefined : lineAt(statement, line);
  if (at === undefined || column > at.text.length) return undefined;
  // The products count a character outside the basic plane as one or as two.
  if (/[\ud800-\udfff]/.test(at.text.slice(0, column))) return undefined;
  return at.start + column + 1;
}

/** The product's own name of the fault: Hive's number or Spark's word. */
function engineCodeOf(reason: string, errorCode: number | undefined): string | undefined {
  const named = /^\w+ \[Error (\d+)\]/.exec(reason)?.[1] ?? /^\[([A-Z][A-Z0-9_.]*)\]/.exec(reason)?.[1];
  const code = named ?? (errorCode !== undefined && errorCode > 0 ? String(errorCode) : undefined);
  return code !== undefined && ENGINE_CODE_PATTERN.test(code) ? code : undefined;
}

/**
 * The failure a status that is no success says, its words cleaned of every one of `forms`. `statement` is the text that
 * was sent, where one was, for the position.
 */
export function serverFailure(status: ServerStatus, forms: readonly string[], statement?: string): HiveError {
  const { sqlState, errorCode, message = "" } = status;
  const outer = reasonOf(message.slice(0, READ_CHARACTERS));
  const reason = outer.replace(JAVA_CLASSES, "").trimStart();
  if (SESSION_GONE.test(reason)) return new SessionGoneError();
  const refused = sqlState === "42501" || NO_PERMISSION.test(outer.replaceAll(/Error operating \w+: /g, ""));
  const engineCode = engineCodeOf(reason, errorCode);
  const position = refused || statement === undefined ? undefined : positionIn(statement, reason);
  return new HiveError(
    refused ? "permission" : "query",
    quoted(message, forms) || "The server refused the statement and gave no reason.",
    {
      ...(engineCode === undefined ? {} : { engineCode }),
      ...(sqlState !== undefined && SQLSTATE_PATTERN.test(sqlState) ? { sqlState } : {}),
      ...(position === undefined ? {} : { position }),
    },
  );
}

export function databaseMissing(database: string): HiveError {
  return configError(`Database "${database}" does not exist on this server, or this user may not see it.`);
}

/** The failure of an OpenSession the server refused. */
export function sessionRefused(status: ServerStatus, forms: readonly string[], database: string): HiveError {
  const failure = serverFailure(status, forms);
  if (failure.kind === "permission") return failure;
  if (/^Failed to open new session: Database .* does not exist$/.test(failure.message))
    return databaseMissing(database);
  return new HiveError("connection", `The server opened no session: ${failure.message}`, failure.facts);
}
