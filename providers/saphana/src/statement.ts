/** What no statement may be, whatever the connection's mode is. */
import { refusedBeforeSend } from "./errors";
import { codeStart, firstWord } from "./tokens";

/** The most one statement may be. */
export const STATEMENT_MAX_BYTES = 4 * 1024 * 1024;

/** @throws {HanaError} For a text that is too long, holds no statement or a NUL, or signs in as another user. */
export function checkStatement(statement: string): void {
  if (Buffer.byteLength(statement, "utf8") > STATEMENT_MAX_BYTES) {
    throw refusedBeforeSend("The statement is longer than 4 MiB.");
  }
  if (statement.includes("\0")) {
    throw refusedBeforeSend("The statement holds a NUL character, and for SAP HANA a text ends at a NUL character.");
  }
  if (/^[;\s]*$/.test(statement.slice(codeStart(statement)))) {
    throw refusedBeforeSend("There is no statement in this text.");
  }
  if (firstWord(statement) === "CONNECT") {
    throw refusedBeforeSend("CONNECT signs in as another user. Make a connection for that user instead.");
  }
}
