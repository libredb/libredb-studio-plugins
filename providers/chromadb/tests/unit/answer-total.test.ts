/** The bound over all the answers of one call: that it adds them up, and that each call counts from nothing. */
import { expect, test } from "bun:test";
import { withinTotal } from "../../src/answer-total";
import type { Send } from "../../src/client";

const MIB = 1_048_576;

test("the answers of one call hold 32 MiB together, and the one that passes it ends the call", async () => {
  let asked = 0;
  const answer = { status: 200, body: {}, bytes: 8 * MIB, weight: 0 };
  const send: Send = async () => {
    asked += 1;
    return answer;
  };
  const bounded = withinTotal(send);
  for (let each = 0; each < 4; each += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one answer after the other, so the fifth is the one refused.
    expect(await bounded({ route: "version" })).toEqual(answer);
  }
  await expect(bounded({ route: "version" })).rejects.toMatchObject({
    kind: "byte-budget-refusal",
    message: "The answers to this call are larger than 32 MiB together, the most one call may take.",
  });
  expect(asked).toBe(5);
  expect(await withinTotal(send)({ route: "version" })).toEqual(answer);
});
