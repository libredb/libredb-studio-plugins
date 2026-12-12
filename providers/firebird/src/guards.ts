/**
 * The refusal the session raises after a statement's prepare and before its execute, from what the prepare described,
 * so a statement is refused before the server runs it and is never rewritten:
 *
 * - `refuseTransactionControl`: Firebird runs a COMMIT, a ROLLBACK or a SET TRANSACTION statement on the transaction
 *   the statement is executed in, which is the one Studio holds for it, so one is refused and the editor's transaction
 *   controls are named instead.
 *
 * Two refusals of node-firebird 2.21.0's defects are retired with node-firebird 2.22.0, which fixed both, each
 * MEASURED 2026-12-12 against Firebird 5.0.4 with 2.27.0 under Node.js and Bun: a result holding a DECFLOAT column
 * (node-firebird#450, the server's -804) now reads, as decimal text (./values), and a value bound to a TIMESTAMP WITH
 * TIME ZONE or a TIME WITH TIME ZONE parameter (node-firebird#451) is now stored as the instant a Date names, or as the
 * text's own zone.
 */
import { STATEMENT_TYPES } from "./driver";
import { QueryError } from "./errors";

/** The words every refusal here opens with. */
const NOT_RUN = "This statement was not run:";

/** The transaction controls by their statement types, each with the words that name it. */
const TRANSACTION_CONTROLS: ReadonlyMap<number, string> = new Map([
  [STATEMENT_TYPES.startTransaction, "SET TRANSACTION"],
  [STATEMENT_TYPES.commit, "COMMIT"],
  [STATEMENT_TYPES.rollback, "ROLLBACK"],
]);

/**
 * Refuses a statement of a transaction control's type.
 *
 * @throws {QueryError} Naming the control and the editor's transaction controls.
 */
export function refuseTransactionControl(type: number): void {
  const words = TRANSACTION_CONTROLS.get(type);
  if (words === undefined) return;
  throw new QueryError(
    `${NOT_RUN} Firebird runs ${words} on the transaction Studio holds for the statement, which would end it behind Studio's back. Use the editor's transaction controls to begin, commit or roll back a transaction.`,
  );
}
