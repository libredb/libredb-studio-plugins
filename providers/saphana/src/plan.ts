/**
 * The estimated plan of a statement, as the rows of the server's own plan table. EXPLAIN PLAN writes them for the
 * connection and never runs the statement, and the rollback behind the read takes them away again.
 */
import { randomBytes } from "node:crypto";
import { type CallContext, type ExecuteAnswer, rowsSource } from "@libredb/provider-sdk/calls";
import { MESSAGE } from "./codec";
import { refusedBeforeSend } from "./errors";
import { queryRows, ReadBudget } from "./result";
import { statementRequest } from "./session";
import type { Sessions } from "./sessions";
import { firstWord } from "./tokens";

const PLANNED: ReadonlySet<string> = new Set([
  "SELECT",
  "WITH",
  "INSERT",
  "UPDATE",
  "DELETE",
  "UPSERT",
  "REPLACE",
  "MERGE",
]);

/** The columns of a plan, by their names in the server's table, with the types it states. */
const COLUMNS = Object.freeze([
  { name: "OPERATOR_NAME", type: "NVARCHAR" },
  { name: "OPERATOR_DETAILS", type: "NCLOB" },
  { name: "TABLE_NAME", type: "NVARCHAR" },
  { name: "OUTPUT_SIZE", type: "DOUBLE" },
  { name: "SUBTREE_COST", type: "DOUBLE" },
  { name: "EXECUTION_ENGINE", type: "NVARCHAR" },
  { name: "OPERATOR_ID", type: "INTEGER" },
  { name: "PARENT_OPERATOR_ID", type: "INTEGER" },
  { name: "LEVEL", type: "INTEGER" },
]);

export async function explain(sessions: Sessions, statement: string, { signal }: CallContext): Promise<ExecuteAnswer> {
  const started = performance.now();
  if (!PLANNED.has(firstWord(statement))) {
    throw refusedBeforeSend("SAP HANA plans SELECT and statements that change rows.");
  }
  const lease = await sessions.forTransaction(signal);
  let done = false;
  try {
    const { session } = lease;
    const name = randomBytes(16).toString("hex");
    const plan = `EXPLAIN PLAN SET STATEMENT_NAME = '${name}' FOR ${statement}`;
    const { warnings } = await session.ask(statementRequest(plan), signal, { commits: false });
    const rows = await queryRows(
      { session, signal, budget: new ReadBudget() },
      `SELECT ${COLUMNS.map((column) => column.name).join(", ")} FROM SYS.EXPLAIN_PLAN_TABLE WHERE STATEMENT_NAME = '${name}' ORDER BY OPERATOR_ID`,
      { commits: false },
    );
    await session.ask({ type: MESSAGE.rollback, parts: [] }, signal, { commits: false });
    done = true;
    return {
      results: [rowsSource(COLUMNS, rows, rows.length)],
      warnings,
      executionTimeMs: Math.round(performance.now() - started),
      pageApplied: false,
    };
  } finally {
    // Closing the connection rolls back what a failure left.
    lease.release(!done);
  }
}
