/** The runs by name: a cancel ends the one it names, and says so once it has ended. */
import { expect, test } from "bun:test";
import { createRuns } from "../../src/runs";

test("a cancel stops the run of its name and waits for its end", async () => {
  const runs = createRuns();
  const [first, second] = [runs.start("first"), runs.start("second")];
  let isTold = false;
  const told = runs.cancel("first").then((found) => ((isTold = true), found));
  expect([first.signal.aborted, second.signal.aborted]).toEqual([true, false]);
  await Bun.sleep(5);
  expect(isTold).toBe(false);
  first.end();
  expect(await told).toBe(true);
  expect(await runs.cancel("first")).toBe(false);
  expect(await runs.cancel("third")).toBe(false);
});

test("a name is taken while its run lasts and free behind it", () => {
  const runs = createRuns();
  const run = runs.start("run");
  expect(() => runs.start("run")).toThrow(
    "A run of this name is already running on this connection. Nothing was read.",
  );
  run.end();
  runs.start("run");
  const unnamed = [runs.start(undefined), runs.start(undefined)];
  for (const each of unnamed) each.end();
});
