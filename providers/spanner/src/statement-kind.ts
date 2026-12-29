/**
 * What a text is before it is sent: one statement, and the way it goes. Only a statement that begins with `INSERT`,
 * `UPDATE` or `DELETE` goes into a transaction that can write, only one that begins with a word of the schema's
 * language goes to the schema's call, and everything else is a query in the server's own read-only transaction.
 */
import type { Dialect } from "./connection-options";
import { refusedBeforeSend, type SpannerError } from "./errors";
import { firstWord, isMark, readTokens, type Tokens } from "./statement-reader";

export type Lane = "query" | "write" | "ddl";

export interface Statement extends Tokens {
  readonly lane: Lane;
  readonly dialect: Dialect;
  /** The text as it is sent, without a `;` at its end; its first character is the first one that was typed. */
  readonly text: string;
}

export const MAX_STATEMENT = 1_000_000;

const WRITES: ReadonlySet<string> = new Set(["INSERT", "UPDATE", "DELETE"]);
const SCHEMA: ReadonlySet<string> = new Set([
  "CREATE",
  "ALTER",
  "DROP",
  "GRANT",
  "REVOKE",
  "ANALYZE",
  "RENAME",
  "REINDEX",
]);
const TRANSACTIONS: ReadonlySet<string> = new Set([
  "BEGIN",
  "START",
  "COMMIT",
  "ROLLBACK",
  "ABORT",
  "SAVEPOINT",
  "SET",
  "RESET",
]);

export const STATEMENT_SENTENCES = Object.freeze({
  empty: "There is no statement in this text. Nothing was sent.",
  tooLong: "This statement is longer than the 1,000,000 characters Spanner takes. Nothing was sent.",
  surrogate: "This text holds half of a character, which cannot be sent. Nothing was sent.",
  second: "This text holds more than one statement. Run them one by one. Nothing was sent.",
  transaction: (word: string) =>
    `Each statement runs in a transaction of its own here, so ${word} has no effect. Nothing was sent.`,
});
const S = STATEMENT_SENTENCES;

const refuse = (sentence: string): SpannerError => refusedBeforeSend(sentence);

export function readStatement(typed: string, dialect: Dialect): Statement {
  if (typed.length > MAX_STATEMENT) throw refuse(S.tooLong);
  if (!typed.isWellFormed()) throw refuse(S.surrogate);
  const { tokens, fault } = readTokens(typed, dialect);
  let end = tokens.length;
  while (end > 0 && isMark(tokens[end - 1], ";")) end -= 1;
  // A text that cannot be read still goes to the server, whose words say what is wrong with it.
  if (end === 0 && fault === undefined) throw refuse(S.empty);
  const own = tokens.slice(0, end);
  if (own.some((token) => isMark(token, ";"))) throw refuse(S.second);
  const word = firstWord(own);
  if (TRANSACTIONS.has(word)) throw refuse(S.transaction(word));
  const text = end === tokens.length ? typed : typed.slice(0, tokens[end]?.from);
  const lane = WRITES.has(word) ? "write" : SCHEMA.has(word) ? "ddl" : "query";
  return { lane, dialect, text, tokens: own, ...(fault === undefined ? {} : { fault }) };
}
