/**
 * What the server says of a request it refused, and the notices it sends: the one place the server's own words enter a
 * sentence. They are classified as they came, and quoted only after `serverText` looked for the password in all of them.
 *
 * The codes are PostgreSQL's. AWS publishes no list of the ones Redshift sends, so where its documents print the words
 * of a refusal the words are read too, and a code this module does not know is a failed statement.
 */
import { SQLSTATE_PATTERN } from "@libredb/provider-sdk/errors";
import { authenticationError, cancelledError, configError, type ErrorFacts, RedshiftError } from "./errors";
import { serverText } from "./server-text";
import { Content } from "./wire";

/** The most of the server's words one sentence holds. */
export const SERVER_TEXT_MAX_CHARACTERS = 4_000;
/** The most of one of the server's texts that is read. */
export const SERVER_TEXT_READ_BYTES = 64 * 1024;

/** An error or a notice of the server, by the letters of its fields. A text longer than is read is undefined. */
export interface Report {
  readonly code: string;
  readonly severity: string;
  readonly message: string | undefined;
  readonly detail: string | undefined;
  readonly hint: string | undefined;
  /** Counted in characters from 1. */
  readonly position: number | undefined;
}

const FIELD = Object.freeze({ severity: "S", code: "C", message: "M", detail: "D", hint: "H", position: "P" });

/** @throws {MalformedError} Where the fields do not end within the message. */
export function readReport(content: Buffer): Report {
  const reader = new Content(content);
  const fields = new Map<string, Buffer>();
  for (let letter = reader.byte(); letter !== 0; letter = reader.byte()) {
    fields.set(String.fromCharCode(letter), reader.text());
  }
  reader.end();
  const text = (letter: string): string | undefined => {
    const bytes = fields.get(letter);
    if (bytes === undefined) return "";
    return bytes.length > SERVER_TEXT_READ_BYTES ? undefined : bytes.toString("utf8");
  };
  const position = text(FIELD.position) ?? "";
  return {
    code: text(FIELD.code) ?? "",
    severity: text(FIELD.severity) ?? "",
    message: text(FIELD.message),
    detail: text(FIELD.detail),
    hint: text(FIELD.hint),
    position: /^[1-9]\d{0,8}$/.test(position) ? Number(position) : undefined,
  };
}

/** Every control character but the tab and the line feed. */
const CONTROLS = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(0x0b)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`,
  "g",
);
const TOO_LONG = "(the server's text was left out because it is longer than 64 KiB)";

/** The server's words, ready to stand in a sentence or in an answer. */
export function quoted(words: string | undefined, forms: readonly string[]): string {
  // A part of a longer text could hold a part of the password that no form matches, so none of it is quoted.
  if (words === undefined || words.length > SERVER_TEXT_READ_BYTES) return TOO_LONG;
  const safe = serverText(words, forms);
  if (safe !== words) return safe;
  const plain = words.replace(CONTROLS, "").trim();
  return plain.length > SERVER_TEXT_MAX_CHARACTERS ? `${plain.slice(0, SERVER_TEXT_MAX_CHARACTERS)}...` : plain;
}

/** The message with its detail and its hint, each on a line of its own. */
export function wordsOf({ message, detail, hint }: Report, forms: readonly string[]): string {
  const lines = [message, detail, hint].map((words) => quoted(words, forms)).filter((line) => line !== "");
  return lines.length === 0 ? "The server refused the statement and gave no reason." : lines.join("\n");
}

/** Where in `statement` its character number `position` begins, counted from 1 as JavaScript counts. */
export function positionIn(statement: string, position: number | undefined): number | undefined {
  if (position === undefined) return undefined;
  let left = position - 1;
  let at = 0;
  while (left > 0 && at < statement.length) {
    at += (statement.codePointAt(at) as number) > 0xffff ? 2 : 1;
    left -= 1;
  }
  return left === 0 ? at + 1 : undefined;
}

const CONNECTION_CODES: ReadonlySet<string> = new Set(["57P01", "57P02", "57P03", "53300"]);

function isOfTheConnection(code: string): boolean {
  return CONNECTION_CODES.has(code) || code.startsWith("08");
}

function factsOf({ code }: Report): ErrorFacts {
  return SQLSTATE_PATTERN.test(code) ? { sqlState: code } : {};
}

/** What an error is read with. */
export interface FailureContext {
  readonly forms: readonly string[];
  /** The user's statement, where the error is one of it. */
  readonly statement?: string | undefined;
  /** Whether the package asked the server to stop. */
  readonly asked: boolean;
}

/** The words AWS's documents print for a statement that was stopped, in both spellings. */
const CANCELLED = /cancell?ed on user's request/i;
const TIME_LIMIT = "The server ended the statement: its statement_timeout or a query monitoring rule stopped it.";

/** The failure of a statement on a connection that is signed in. */
export function serverFailure(report: Report, { forms, statement, asked }: FailureContext): RedshiftError {
  const facts = factsOf(report);
  const { code, message = "" } = report;
  if (code === "57014" || CANCELLED.test(message)) {
    return asked ? cancelledError() : new RedshiftError("timeout", TIME_LIMIT, facts);
  }
  if (code === "42501") return new RedshiftError("permission", wordsOf(report, forms), facts);
  if (isOfTheConnection(code)) return new RedshiftError("connection", wordsOf(report, forms), facts);
  const position = statement === undefined ? undefined : positionIn(statement, report.position);
  return new RedshiftError("query", wordsOf(report, forms), {
    ...facts,
    ...(position === undefined ? {} : { position }),
  });
}

/** The failure of a sign-in to `database`. */
export function signInFailure(report: Report, database: string, forms: readonly string[]): RedshiftError {
  const facts = factsOf(report);
  if (report.code === "3D000") return configError(`The server has no database ${quoted(database, forms)}.`);
  if (isOfTheConnection(report.code)) return new RedshiftError("connection", wordsOf(report, forms), facts);
  return authenticationError(`The server refused the sign-in: ${wordsOf(report, forms)}`, facts);
}
