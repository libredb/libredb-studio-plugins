/** The bound over all the answers of one call: that it adds them up, and that each call counts from nothing. */
import { expect, test } from "bun:test";
import { CALL_TOTAL, withinTotal } from "../../src/answer-total";
import type { Send } from "../../src/client";
import { ConsulError, TotalReached } from "../../src/errors";

const MIB = 1_048_576;
const LEADER = { name: "leader" } as const;

test.each([
  [{ bytes: 16 * MIB, parts: 0 }, "The answers to this call are larger than 64 MiB together, the most it may take."],
  [
    { bytes: 1, parts: 500_000 },
    "The answers to this call hold more than 2,000,000 values together, the most it may take.",
  ],
])("the answer that passes a bound ends the call: %j", async (size, message) => {
  let asked = 0;
  const answer = { body: {}, whole: "yes", defaultPolicy: undefined, ...size } as const;
  const send: Send = async () => {
    asked += 1;
    return answer;
  };
  const bounded = withinTotal(send, CALL_TOTAL);
  for (let each = 0; each < 4; each += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one answer after the other, so the fifth is the one refused.
    expect(await bounded(LEADER)).toEqual(answer);
  }
  await expect(bounded(LEADER)).rejects.toMatchObject({ kind: "byte-budget-refusal", message });
  expect(asked).toBe(5);
  expect(await withinTotal(send, CALL_TOTAL)(LEADER)).toEqual(answer);
});

test("an answer that was refused as too large counts as the largest one, and another failure as none", async () => {
  const failures = ["byte-budget-refusal", "permission", "byte-budget-refusal", "byte-budget-refusal"] as const;
  let at = 0;
  const bounded = withinTotal(async () => {
    throw new ConsulError(failures[at++] ?? "database", "refused");
  }, CALL_TOTAL);
  for (let each = 0; each < 3; each += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one answer after the other, so the fourth is the one over the bound.
    await expect(bounded(LEADER)).rejects.toMatchObject({ message: "refused" });
  }
  await expect(bounded(LEADER)).rejects.toBeInstanceOf(TotalReached);
});
