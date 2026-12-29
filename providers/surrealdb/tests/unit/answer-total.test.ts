/** The bound over the answers of one call. */
import { expect, test } from "bun:test";
import { withinTotal } from "../../src/answer-total";

test("the answer that passes 32 MiB ends the call, and each call counts for itself", async () => {
  const send = async () => ({ results: [], bytes: 12 * 1_048_576 });
  const bounded = withinTotal(send);
  await bounded({ text: "RETURN 1", scope: {} });
  await bounded({ text: "RETURN 1", scope: {} });
  await expect(bounded({ text: "RETURN 1", scope: {} })).rejects.toThrow("larger than 32 MiB together");
  await withinTotal(send)({ text: "RETURN 1", scope: {} });
});
