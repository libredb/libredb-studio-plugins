/**
 * The agent read's budget check and its row and byte sentences, as Studio words them for every provider
 * (src/lib/db/read-only-budget.ts at 99045ca7a).
 */
import { describe, expect, test } from "bun:test";
import {
  assertReadOnlyBudget,
  BudgetedRows,
  byteBudgetSentence,
  measureResultBytes,
  type ReadOnlyStatementBudget,
  rowBudgetSentence,
} from "../../src/read-only-budget";

const BUDGET: ReadOnlyStatementBudget = { statementTimeoutMs: 1000, maxResultRows: 10, maxResultBytes: 4096 };

describe("assertReadOnlyBudget", () => {
  test("admits a budget of positive integers in range", () => {
    expect(() => assertReadOnlyBudget(BUDGET)).not.toThrow();
  });

  test.each([
    [
      "a zero timeout",
      { ...BUDGET, statementTimeoutMs: 0 },
      "statementTimeoutMs must be a positive integer <= 2147483647",
    ],
    ["a timeout past setTimeout's ceiling", { ...BUDGET, statementTimeoutMs: 2_147_483_648 }, "statementTimeoutMs"],
    ["a fractional row budget", { ...BUDGET, maxResultRows: 1.5 }, "maxResultRows must be a positive integer"],
    ["a byte budget that is no number", { ...BUDGET, maxResultBytes: "4096" as unknown as number }, "maxResultBytes"],
  ])("refuses %s as the query kind, naming the field", (_label, budget, words) => {
    try {
      assertReadOnlyBudget(budget);
      throw new Error("assertReadOnlyBudget admitted it");
    } catch (error) {
      expect((error as { kind?: string }).kind).toBe("query");
      expect((error as Error).message).toContain(words);
    }
  });
});

describe("the row and byte sentences and the byte measure", () => {
  test("are Studio's words, and a bigint is measured as its decimal text", () => {
    expect(rowBudgetSentence(11, 10)).toBe("Read-only execution exceeded the row budget: 11 rows > 10 allowed");
    expect(byteBudgetSentence(5000, 4096)).toBe(
      "Read-only execution exceeded the byte budget: 5000 bytes > 4096 allowed",
    );
    expect(measureResultBytes([{ n: BigInt("12345678901234567890") }])).toBe(
      Buffer.byteLength('[{"n":"12345678901234567890"}]'),
    );
  });
});

describe("the rows of a read as they come", () => {
  const row = { v: "xxxx" };
  const taken = (count: number, maxResultRows: number, maxResultBytes: number) => {
    const read = new BudgetedRows({ maxResultRows, maxResultBytes });
    for (let index = 0; index < count; index += 1) read.take(row);
    return read;
  };

  test("are measured as the list they make, an empty one too", () => {
    for (const count of [0, 1, 2, 5]) {
      expect(taken(count, 10, 1000).bytes).toBe(measureResultBytes(Array.from({ length: count }, () => row)));
    }
  });

  test("are held up to the budget, and counted but not held past it", () => {
    const bytes = measureResultBytes([row, row]);

    const within = taken(2, 2, bytes);
    expect([within.rows.length, within.overRows, within.overBytes]).toEqual([2, false, false]);
    const overRows = taken(3, 2, 1000);
    expect([overRows.rows.length, overRows.count, overRows.overRows, overRows.overBytes]).toEqual([0, 3, true, false]);
    const overBytes = taken(3, 10, bytes);
    expect([overBytes.rows.length, overBytes.count, overBytes.overRows, overBytes.overBytes]).toEqual([
      0,
      3,
      false,
      true,
    ]);
  });
});
