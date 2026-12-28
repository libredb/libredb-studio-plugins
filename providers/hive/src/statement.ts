/**
 * The text of a statement as it is sent: the caller's, without the `;` at its end, which Hive refuses. Nothing in
 * front of it is cut, so a place in the text sent is the same place in the caller's.
 */
import type { GrammarFacts } from "@libredb/provider-sdk/manifest";
import { grammarFromFacts, readSqlSpan, splitStatements, type SqlGrammar } from "@libredb/provider-sdk/sql";
import manifest from "../libredb-provider.json" with { type: "json" };
import type { HiveEngine } from "./connection-options";
import { refusedBeforeSend } from "./errors";

/** The most one statement may be. */
export const STATEMENT_MAX_BYTES = 1024 * 1024;

const [HIVE, IMPALA] = manifest.engines;

const GRAMMARS: Readonly<Record<HiveEngine, SqlGrammar>> = {
  hive: grammarFromFacts(HIVE.sqlText.grammar as unknown as GrammarFacts),
  impala: grammarFromFacts(IMPALA.sqlText.grammar as unknown as GrammarFacts),
};

/** Where the code of `text` starts, past white space and comments. */
function codeStart(text: string, grammar: SqlGrammar): number {
  let at = 0;
  for (;;) {
    const span = readSqlSpan(text, at, grammar);
    if (span === null || (span.kind !== "whitespace" && !/comment/.test(span.kind))) return at;
    at = span.end;
  }
}

/** @throws {HiveError} For a text without a statement, one that is too long, and an administration command of Impala. */
export function sentText(engine: HiveEngine, statement: string): string {
  if (Buffer.byteLength(statement, "utf8") > STATEMENT_MAX_BYTES) {
    throw refusedBeforeSend("The statement is longer than 1 MiB.");
  }
  const grammar = GRAMMARS[engine];
  const statements = splitStatements(statement, grammar).filter(({ sql }) => codeStart(sql, grammar) < sql.length);
  const [only] = statements;
  if (only === undefined) throw refusedBeforeSend("There is no statement in this text.");
  // `:shutdown()` stops an Impala daemon, for everybody who uses it.
  if (statement[codeStart(statement, grammar)] === ":") {
    throw refusedBeforeSend("Studio does not send Impala's administration commands.");
  }
  // A text of several statements is sent as it is, for the server to refuse.
  return statements.length === 1 ? statement.slice(0, only.end) : statement;
}
