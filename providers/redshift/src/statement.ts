/** What a statement is to the package before it is sent. */
import { refusedBeforeSend } from "./errors";
import { refuseWrite } from "./read-only";
import { firstWord, holdsInto, readTokens } from "./tokens";

/** The most one statement may be, as the server's guide says. */
export const STATEMENT_MAX_BYTES = 16 * 1024 * 1024;

export interface StatementFacts {
  /** Whether the server may be asked for a page of its rows and no more. */
  readonly paged: boolean;
  /** Whether it can change nothing, neither a row nor the session it runs in. */
  readonly reads: boolean;
  readonly shows: boolean;
}

/** @throws {RedshiftError} For a text that is too long or holds a NUL, which ends a text in the protocol. */
export function checkStatement(statement: string): void {
  if (Buffer.byteLength(statement, "utf8") > STATEMENT_MAX_BYTES) {
    throw refusedBeforeSend("The statement is longer than 16 MB.");
  }
  if (statement.includes("\0")) throw refusedBeforeSend("The statement holds a NUL character.");
}

export function factsOf(statement: string): StatementFacts {
  const reading = readTokens(statement);
  const first = firstWord(reading);
  const asks = first === "SELECT" || first === "WITH";
  return {
    // A query that makes a table is run whole: a server that stopped it at the page would make a part of the table.
    paged: asks && reading.unread === undefined && !holdsInto(reading),
    reads: refuseWrite(statement) === undefined,
    shows: first === "SHOW",
  };
}
