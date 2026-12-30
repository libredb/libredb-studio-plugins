/** What no statement may be, whatever the connection's mode is, and where in one the server's words place a fault. */
import type { Charset } from "./charset";
import { refusedBeforeSend } from "./errors";
import { refuseWrite } from "./read-only";
import { firstWords, isSign, type Token, tokensOf } from "./tokens";

/** The most one statement may be: the server takes long to read a longer one. */
export const STATEMENT_MAX_BYTES = 1024 * 1024;

/** The settings that change where a string or a name ends, which this package reads as they are by default. */
const READING_SETTINGS = /no_backslash_escapes|ansi_quotes/i;

/**
 * The bytes of `statement`, as they are sent.
 *
 * @throws {CubridError} For a text that is too long, holds no statement, more than one or a character that cannot be
 *   sent, or changes how the server reads statements.
 */
export function encodeStatement(statement: string, charset: Charset): Buffer {
  if (statement.includes("\0")) {
    throw refusedBeforeSend("The statement holds a NUL character, and for CUBRID a text ends at a NUL character.");
  }
  const bytes = charset.encode(statement);
  if (bytes === undefined) throw refusedBeforeSend(`The text holds a character that ${charset.name} does not have.`);
  if (bytes.length > STATEMENT_MAX_BYTES) throw refusedBeforeSend("The statement is longer than 1 MiB.");
  const tokens = [...tokensOf(statement)];
  if (tokens.every((token) => isSign(token, ";"))) throw refusedBeforeSend("There is no statement in this text.");
  const [first, second] = firstWords(statement, 2);
  if (goesOn(tokens) && !holdsBody(statement)) {
    // The server runs the first and drops the rest without a word.
    throw refusedBeforeSend("Send one statement at a time.");
  }
  const sets = first === "PREPARE" || (first === "SET" && second === "SYSTEM");
  if (
    sets &&
    tokens.some(({ kind, at, end }) => kind === "string" && READING_SETTINGS.test(statement.slice(at, end)))
  ) {
    throw refusedBeforeSend(
      "This setting changes how statements are read. This provider reads them with CUBRID's defaults only.",
    );
  }
  return bytes;
}

/** Whether something stands behind a semicolon. */
function goesOn(tokens: readonly Token[]): boolean {
  const end = tokens.findIndex((token) => isSign(token, ";"));
  return end !== -1 && tokens.slice(end).some((token) => !isSign(token, ";"));
}

/** Whether the statement makes a routine, whose body has semicolons of its own. */
function holdsBody(statement: string): boolean {
  const words = firstWords(statement, 4).join(" ");
  return /^CREATE (?:OR REPLACE )?(?:PROCEDURE|FUNCTION)\b/.test(words);
}

/**
 * Whether `statement` may leave something on its connection for a later one: a setting, a session variable, a prepared
 * statement, or the number LAST_INSERT_ID answers, which a routine and a trigger set too. Only what the read-only gate
 * would send leaves nothing, and of that no text with a colon, which stores a value under a label or reads one.
 */
export const leavesState = (statement: string): boolean =>
  refuseWrite(statement) !== undefined ||
  (statement.includes(":") && [...tokensOf(statement)].some((token) => isSign(token, ":")));

/** Whether `statement` may ask for what the one before it on its connection did. */
export const asksOfLast = (statement: string): boolean => /LAST_INSERT_ID|ROW_COUNT/i.test(statement);

const PLACE = /In line (\d{1,9}), column (\d{1,9})\b/;
const UNEXPECTED = /unexpected '([^'\n]{1,200})/;
/** A word that belongs to the string directly behind it. */
const INTRODUCER = /^(?:N|B|X|_UTF8|_EUCKR|_ISO88591|_BINARY)$/;

/**
 * Where in `statement` the server's `words` place a fault, counted from 1. The server counts bytes from 1 in a line, and
 * nothing for what stands in quotes, so a place is told only where the text there is the one the server names.
 */
export function positionOf(statement: string, words: string, charset: Charset): number | undefined {
  const place = PLACE.exec(words);
  const found = UNEXPECTED.exec(words)?.[1];
  if (place === null || found === undefined) return undefined;
  const wanted = { line: Number(place[1]), column: Number(place[2]) };
  let [line, column, at] = [1, 1, 0];
  /** Counts the text up to `end`, and answers the place where it is reached before. */
  const walk = (end: number, quoted: boolean): number | undefined => {
    while (at < end) {
      if (line === wanted.line && column === wanted.column && statement.startsWith(found, at)) return at + 1;
      const character = String.fromCodePoint(statement.codePointAt(at) as number);
      if (character === "\n") [line, column] = [line + 1, quoted ? 0 : 1];
      else if (!quoted) column += character < "\u0080" ? 1 : (charset.encode(character)?.length ?? 1);
      at += character.length;
    }
    return undefined;
  };
  let before: Token | undefined;
  for (const token of tokensOf(statement)) {
    const isQuoted = token.kind === "string" || token.kind === "name";
    const prefixed = before?.kind === "word" && before.end === token.at && INTRODUCER.test(before.text);
    if (isQuoted) {
      const start = token.kind === "string" && prefixed ? (before as Token).at : token.at;
      const position = walk(start, false) ?? walk(token.end, true);
      if (position !== undefined) return position;
    }
    before = token;
  }
  return walk(statement.length, false);
}
