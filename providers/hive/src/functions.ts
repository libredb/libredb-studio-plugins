/**
 * The package's function table, by engine id and by the name the manifest states: the statement that asks for a plan.
 *
 * The plan is the plain `EXPLAIN`, in both modes, because Hive's `EXPLAIN ANALYZE` runs the statement it explains. It is
 * drawn as the rows the server answers, so the manifest names no renderer. A statement that is no SELECT is declined
 * with no sentence, since Studio's own says that only a query can be explained.
 */
import type { PlanStatementFunction } from "@libredb/provider-sdk/calls";
import { classifySelectPrefix } from "@libredb/provider-sdk/sql";

export const planStatement: PlanStatementFunction = (_format, statement, _mode, grammar) =>
  classifySelectPrefix(statement, grammar) === null ? { declined: null } : { statement: `EXPLAIN ${statement}` };

export const HIVE_FUNCTIONS = Object.freeze({
  hive: Object.freeze({ planStatement }),
  impala: Object.freeze({ planStatement }),
});
