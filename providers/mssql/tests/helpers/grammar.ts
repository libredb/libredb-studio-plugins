/**
 * SQL Server's SQL grammar as the package's tests read it: the grammar facts its manifest states, compiled by the
 * SDK's `grammarFromFacts`, as src/provider.ts compiles them for a session.
 */
import { grammarFromFacts, type SqlGrammar } from "@libredb/provider-sdk/sql";
import manifest from "../../libredb-provider.json" with { type: "json" };

export const MSSQL_TEST_GRAMMAR: SqlGrammar = grammarFromFacts(
  manifest.engines[0].sqlText.grammar as Parameters<typeof grammarFromFacts>[0],
);
