/**
 * What a read-only connection refuses, for a product whose writes are guarded (`product.ts`). It is the first of two
 * holds: a statement this file lets through runs in a read-only transaction of the server (`read-only-answer.ts`).
 *
 * The rule is positive: what is not known to only read is refused, so a statement a later release adds is as well.
 */
import { readSqlSpan, readSqlWord } from "@libredb/provider-sdk/sql";
import { onlyReads, TRINO_READING } from "./reading";

const NOT_A_READ =
  "Only a statement that begins with SELECT, WITH, TABLE, VALUES, SHOW, DESCRIBE or EXPLAIN and calls no table function runs here.";

/** The options of EXPLAIN in their brackets, and how much of the text is looked through for them. */
const EXPLAIN_OPTIONS = /^\(\s*(?:TYPE|FORMAT)\s+[A-Za-z]+(?:\s*,\s*(?:TYPE|FORMAT)\s+[A-Za-z]+)*\s*\)/i;
const EXPLAIN_OPTIONS_LENGTH = 200;

/** Where the code after the white space and the comments at `at` begins. */
function afterTrivia(text: string, at: number): number {
  let next = at;
  for (;;) {
    const span = readSqlSpan(text, next, TRINO_READING);
    if (span === null || !["whitespace", "line-comment", "block-comment"].includes(span.kind)) return next;
    next = span.end;
  }
}

/**
 * The statement `text` asks the plan of, where it begins with EXPLAIN, and `text` itself otherwise. Options in another
 * form than the one above stay with the statement, which then is none that reads.
 */
function explained(text: string): string {
  let at = afterTrivia(text, 0);
  const first = readSqlWord(text, at);
  if (first?.text !== "EXPLAIN") return text;
  at = afterTrivia(text, first.end);
  for (const word of ["ANALYZE", "VERBOSE"]) {
    const read = readSqlWord(text, at);
    if (read?.text === word) at = afterTrivia(text, read.end);
  }
  const options = EXPLAIN_OPTIONS.exec(text.slice(at, at + EXPLAIN_OPTIONS_LENGTH));
  return text.slice(at + (options?.[0].length ?? 0));
}

/** Why `statement` is not sent while the connection is read-only, or undefined for one that only reads. */
export function refuseWrite(statement: string): string | undefined {
  return onlyReads(explained(statement)) ? undefined : NOT_A_READ;
}

/** Why an act of Studio's own that changes something is not done while the connection is read-only. */
export function refuseAct(act: "kill" | "edit"): string {
  return act === "kill" ? "Terminate Query does not run here." : "A definition is not changed here.";
}
