/** What the first words of a statement say of it before it is sent, and so how its answer and its stop are read. */
import { type Pieces, SIGN, WORD } from "./reading";

export interface StatementShape {
  /** Whether its answer counts its own rows: a query. */
  readonly isQuery: boolean;
  /** Whether it changes nothing, as its first word says. */
  readonly isRead: boolean;
  /** Whether it changes only the session it runs in, which is over with it. */
  readonly isForSession: boolean;
}

const QUERIES: ReadonlySet<string> = new Set(["SELECT", "WITH", "VALUES"]);
const READS: ReadonlySet<string> = new Set([...QUERIES, "SHOW", "DESCRIBE", "DESC", "EXPLAIN"]);
const FOR_SESSION: ReadonlySet<string> = new Set(["USE", "SET", "RESET"]);

export function shapeOf(text: string, { kinds, starts, ends }: Pieces): StatementShape {
  const wordAt = (index: number): string =>
    kinds[index] === WORD ? text.slice(starts[index], ends[index]).toUpperCase() : "";
  let at = 0;
  while (kinds[at] === SIGN && text[starts[at] as number] === "(") at += 1;
  const first = wordAt(at);
  return {
    isQuery: QUERIES.has(first),
    isRead: READS.has(first),
    isForSession: FOR_SESSION.has(first) || (first === "ALTER" && wordAt(at + 1) === "SESSION"),
  };
}
