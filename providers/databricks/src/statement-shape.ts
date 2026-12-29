/** What the first words of a statement say of it before it is sent: a block, a setting, a write that answers counts. */
import { codeOf } from "./reading";

export interface StatementShape {
  /** Whether it is a block of statements, or makes a procedure of one. */
  readonly isBlock: boolean;
  /** Whether it changes only the session it runs in, which is over with it. */
  readonly isForSession: boolean;
  /** Whether its one row says how many rows it changed. */
  readonly changesRows: boolean;
}

const FOR_SESSION: ReadonlySet<string> = new Set(["USE", "SET", "RESET", "DECLARE"]);
const CHANGES: ReadonlySet<string> = new Set(["INSERT", "UPDATE", "DELETE", "MERGE", "COPY"]);

export function shapeOf(statement: string): StatementShape {
  const first: string[] = [];
  let begins = false;
  let makesProcedure = false;
  for (const word of codeOf(statement)) {
    if (first.length < 4) first.push(word);
    else if (!makesProcedure) break;
    makesProcedure ||= word === "PROCEDURE" && first[0] === "CREATE";
    begins ||= word === "BEGIN";
    if (makesProcedure && begins) break;
  }
  const [one = "", two = "", three = "", four = ""] = first;
  const made = one !== "CREATE" ? "" : two === "OR" && three === "REPLACE" ? four : two;
  return {
    isBlock: one === "BEGIN" || (two === ":" && three === "BEGIN") || (makesProcedure && begins),
    isForSession: FOR_SESSION.has(one) || made === "TEMP" || made === "TEMPORARY",
    changesRows: CHANGES.has(one),
  };
}
