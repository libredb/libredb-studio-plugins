/** What tells a text that is read once from one that is read again and again, by the coarse clock of Windows as well. */
import { expect, test } from "bun:test";
import { growthOf, QUADRATIC } from "../helpers/growth";

/** A clock that moves in `step` microseconds, and work that takes `cost` of them for a size. A look at it takes one. */
function timed(step: number, cost: (size: number) => number) {
  let now = 0;
  return {
    clock: () => {
      now += 1;
      return Math.floor(now / step) * step;
    },
    work: (size: number): void => {
      now += cost(size);
    },
  };
}

test.each([1, 15_625])("a clock that moves in steps of %d microseconds tells one reading from many", (step) => {
  for (const least of [1, 700, 3_000, 5_000, 9_000, 15_000, 16_000, 40_000, 90_000]) {
    const once = timed(step, (size) => least * size);
    expect([least, growthOf(once.work, 1, once.clock) < QUADRATIC]).toEqual([least, true]);
    const again = timed(step, (size) => least * size * size);
    expect([least, growthOf(again.work, 1, again.clock) > QUADRATIC]).toEqual([least, true]);
  }
});
