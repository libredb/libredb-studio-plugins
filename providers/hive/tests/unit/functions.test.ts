/** The statement Studio asks a plan with. */
import { expect, test } from "bun:test";
import type { GrammarFacts } from "@libredb/provider-sdk/manifest";
import { grammarFromFacts } from "@libredb/provider-sdk/sql";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { HIVE_FUNCTIONS, planStatement } from "../../src/functions";
import { refuseWrite } from "../../src/read-only";

const plan = (engine: (typeof manifest.engines)[number], statement: string, mode: "estimate" | "analyze") =>
  planStatement(
    engine.editor.explainFormat,
    statement,
    mode,
    grammarFromFacts(engine.sqlText.grammar as unknown as GrammarFacts),
  );

test("a query is explained and never run, whatever the mode", () => {
  for (const engine of manifest.engines) {
    expect(HIVE_FUNCTIONS[engine.id as "hive" | "impala"].planStatement).toBe(planStatement);
    for (const statement of ["SELECT 1", "WITH a AS (SELECT 1) SELECT * FROM a"]) {
      for (const mode of ["estimate", "analyze"] as const) {
        const asked = plan(engine, statement, mode);
        expect(asked).toEqual({ statement: `EXPLAIN ${statement}` });
        expect(refuseWrite(`EXPLAIN ${statement}`)).toBeUndefined();
      }
    }
    expect(plan(engine, "DROP TABLE t", "estimate")).toEqual({ declined: null });
  }
});
