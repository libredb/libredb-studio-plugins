/**
 * The SQL grammars the package declares, each its engine's grammar facts in the manifest (`sqlText.grammar`) compiled by
 * the SDK's `grammarFromFacts`: the grammar Studio's own SQL readers read the engine's statements with, so the package
 * reads a statement where Studio reads it. The transport reads it to find the terminator it drops (`http-transport.ts`),
 * and the agent fence to bound the one statement it admits (`agent-boundary.ts`).
 */
import type { GrammarFacts } from "@libredb/provider-sdk/manifest";
import { grammarFromFacts, type SqlGrammar } from "@libredb/provider-sdk/sql";
import manifest from "../libredb-provider.json" with { type: "json" };
import type { TrinoDialectId } from "./transport";

/** The grammar of each engine the manifest declares, by its id. */
export const SQL_GRAMMARS = Object.freeze(
  Object.fromEntries(
    manifest.engines.map(({ id, sqlText }) => [id, grammarFromFacts(sqlText.grammar as unknown as GrammarFacts)]),
  ),
) as Readonly<Record<TrinoDialectId, SqlGrammar>>;

/** Trino's grammar: a `#` and a `//` are code, a double-quoted run is a name. */
export const TRINO_SQL_GRAMMAR: SqlGrammar = SQL_GRAMMARS.trino;
