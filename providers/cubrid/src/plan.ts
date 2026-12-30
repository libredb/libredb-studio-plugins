/**
 * The plan of a statement, as the server's own text. PREPARE and EXECUTE are both told that only the plan is wanted, so
 * nothing runs, and the rollback behind it ends what they opened.
 */
import { type CallContext, type ExecuteAnswer, rowsSource } from "@libredb/provider-sdk/calls";
import { refusedBeforeSend } from "./errors";
import { endRead } from "./result";
import { withoutControls } from "./server-failure";
import { serverText } from "./server-text";
import { EXECUTE, PREPARE, type Session } from "./session";
import type { Sessions } from "./sessions";
import { positionOf } from "./statement";
import { openingWord } from "./tokens";

const PLANNED: ReadonlySet<string> = new Set(["SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "REPLACE", "MERGE"]);
/** The most of a plan that is read, of which its whole lines are shown. */
export const PLAN_MAX_BYTES = 1024 * 1024;

/**
 * The lines of `plan` that are shown. No more than those is read: looking for the password in every reading of a text
 * takes many times its bytes, and an answer may hold 32 MiB. No form of the password holds a line end, so one that
 * stands across the bound is on the line that is left out, however it is escaped.
 */
export function shownPlan(plan: Buffer, { forms, charset }: Pick<Session, "forms" | "charset">): string[] {
  const goesOn = plan.length > PLAN_MAX_BYTES;
  const whole = goesOn ? plan.subarray(0, plan.lastIndexOf("\n", PLAN_MAX_BYTES - 1) + 1) : plan;
  const text = charset.decode(whole).replaceAll("\0", "");
  const lines = withoutControls(serverText(text, forms)).trim().split(/\r?\n/);
  if (goesOn) lines.push("The plan goes on: Studio shows the lines of its first 1 MiB.");
  return lines;
}

export async function explain(
  sessions: Sessions,
  { statement, text }: { readonly statement: string; readonly text: Buffer },
  { signal }: CallContext,
): Promise<ExecuteAnswer> {
  const started = performance.now();
  if (!PLANNED.has(openingWord(statement)))
    throw refusedBeforeSend("CUBRID plans SELECT and statements that change rows.");
  const lease = await sessions.forTransaction(signal);
  try {
    const { session } = lease;
    const positionIn = (words: string): number | undefined => positionOf(statement, words, session.charset);
    const asking = { signal, positionIn };
    const prepared = await session.prepare(text, false, asking, PREPARE.plan);
    await session.execute(prepared, { ...asking, commits: false, fetches: false, flag: EXECUTE.planOnly });
    const plan = await session.planText(prepared, asking);
    await endRead(session, prepared);
    const lines = shownPlan(plan, session);
    return {
      results: [
        rowsSource(
          [{ name: "Plan", type: "STRING" }],
          lines.map((line) => [line]),
          lines.length,
        ),
      ],
      warnings: [],
      executionTimeMs: Math.round(performance.now() - started),
      pageApplied: false,
    };
  } finally {
    // The end of the connection rolls back what a failure left.
    lease.release();
  }
}
