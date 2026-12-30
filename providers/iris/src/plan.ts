/** The plan of a statement: EXPLAIN in front of it, which runs nothing. */
import { refusedBeforeSend } from "./errors";
import type { Statement } from "./statement";

const PLANNED: ReadonlySet<string> = new Set(["SELECT", "WITH", "UPDATE", "DELETE"]);
const NO_PLAN =
  "InterSystems IRIS explains a SELECT, an UPDATE and a DELETE, and no other statement. Nothing was sent.";

/** The text that asks for the plan. STAT is never written: it would run the statement. */
export function planOf({ verb, text }: Statement): string {
  if (!PLANNED.has(verb)) throw refusedBeforeSend(NO_PLAN);
  return `EXPLAIN ${text}`;
}

/** The lines of a plan, each a row, since the server writes the whole of it into one cell. Empty ones are left out. */
export function planLines(values: readonly (readonly unknown[])[]): readonly (readonly unknown[])[] {
  return values.flatMap((row) =>
    row.flatMap((cell) =>
      String(cell)
        .split(/\r?\n/)
        .filter((line) => line.trim() !== "")
        .map((line) => [line]),
    ),
  );
}
