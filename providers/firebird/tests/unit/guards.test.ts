/**
 * The refusal the session raises after a statement's prepare and before its execute (src/guards.ts): a COMMIT, a
 * ROLLBACK or a SET TRANSACTION, which would end or replace the transaction the statement runs in. The refusals of a
 * DECFLOAT column and of a value bound to a zoned parameter, node-firebird 2.21.0's defects, are retired with 2.22.0;
 * tests/integration/firebird-provider.test.ts holds that both now run.
 */
import { describe, expect, test } from "bun:test";
import { QueryError } from "../../src/errors";
import { refuseTransactionControl } from "../../src/guards";

/** What `work` raised, or a failure of the test when it raised nothing. */
function raised(work: () => void): QueryError {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(QueryError);
    return error as QueryError;
  }
  throw new Error("Nothing was raised.");
}

describe("the transaction control refusal", () => {
  test.each([
    [9, "SET TRANSACTION"],
    [10, "COMMIT"],
    [11, "ROLLBACK"],
  ])("a statement of type %d (%s) is refused before the execute", (type, words) => {
    const error = raised(() => refuseTransactionControl(type));
    expect(error.message).toBe(
      `This statement was not run: Firebird runs ${words} on the transaction Studio holds for the statement, which would end it behind Studio's back. Use the editor's transaction controls to begin, commit or roll back a transaction.`,
    );
  });

  test("every other statement type passes", () => {
    for (const type of [1, 2, 3, 4, 5, 8, 12, 13, 14]) expect(() => refuseTransactionControl(type)).not.toThrow();
  });
});
