/** The runner loads scripts/runner/node-timers.ts into every test file, so a time Node.js refuses fails there. */
import { expect, test } from "bun:test";

test("a timer of a test file takes the times alone that Node.js takes", () => {
  for (const delay of [0.5, 29_991.3, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31]) {
    expect(() => AbortSignal.timeout(delay)).toThrow(RangeError);
  }
  for (const delay of [0, 1, 30_000, 2 ** 31 - 1]) expect(AbortSignal.timeout(delay)).toBeInstanceOf(AbortSignal);
});
