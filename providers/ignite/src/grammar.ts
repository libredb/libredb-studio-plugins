/** The server's grammar as the manifest states it, compiled once for every module that reads a statement. */
import type { GrammarFacts } from "@libredb/provider-sdk/manifest";
import { grammarFromFacts, readSqlSpan } from "@libredb/provider-sdk/sql";
import manifest from "../libredb-provider.json" with { type: "json" };

const GRAMMAR = grammarFromFacts(manifest.engines[0]!.sqlText.grammar as GrammarFacts);

/** The quote or the comment that begins at `at`, or null. A bracket and a dollar are signs, since neither quotes here. */
export function spanAt(text: string, at: number): ReturnType<typeof readSqlSpan> {
  return text[at] === "[" || text[at] === "$" ? null : readSqlSpan(text, at, GRAMMAR);
}
