/** The bound over all the answers of one call: that it adds them up, and that each call counts from nothing. */
import { expect, test } from "bun:test";
import { withinTotal } from "../../src/answer-total";
import type { Send } from "../../src/client";

const MIB = 1_048_576;
const STATUS = { name: "status" } as const;

test.each([
  [{ bytes: 16 * MIB, parts: 0 }, "The answers to this call are larger than 64 MiB together, the most it may take."],
  [
    { bytes: 1, parts: 500_000 },
    "The answers to this call hold more than 2,000,000 values together, the most it may take.",
  ],
])("the answer that passes a bound ends the call: %j", async (size, message) => {
  let asked = 0;
  const answer = { body: {}, ...size } as const;
  const send: Send = async () => {
    asked += 1;
    return answer;
  };
  const bounded = withinTotal(send);
  for (let each = 0; each < 4; each += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one answer after the other, so the fifth is the one refused.
    expect(await bounded(STATUS)).toEqual(answer);
  }
  await expect(bounded(STATUS)).rejects.toMatchObject({ kind: "byte-budget-refusal", message });
  expect(asked).toBe(5);
  expect(await withinTotal(send)(STATUS)).toEqual(answer);
});
