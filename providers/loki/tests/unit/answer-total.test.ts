/** The bound over all the answers of one call. */
import { expect, test } from "bun:test";
import { withinTotal } from "../../src/answer-total";
import type { Send } from "../../src/client";

test("the answers of one call hold 64 MiB together, and the one that passes it ends the call", async () => {
  let asked = 0;
  const send: Send = async () => {
    asked += 1;
    return { data: [], bytes: 32 * 1_048_576, warnings: [] };
  };
  const bounded = withinTotal(send);
  await bounded({ route: "labels" });
  await bounded({ route: "labels" });
  await expect(bounded({ route: "labels" })).rejects.toMatchObject({
    kind: "byte-budget-refusal",
    message: "The answers to this call are larger than 64 MiB together, the most one call may take.",
  });
  expect(asked).toBe(3);
  // Another call counts from nothing.
  await withinTotal(send)({ route: "labels" });
});
