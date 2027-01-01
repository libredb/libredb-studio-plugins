/** The runs a cancel finds by name. */
import { expect, test } from "bun:test";
import { createRuns } from "../../src/runs";

test("a cancel ends the run it names and no other", () => {
  const runs = createRuns();
  const [a, b, unnamed] = [runs.start("a"), runs.start("b"), runs.start(undefined)];
  expect(runs.cancel("a")).toBeTrue();
  expect([a.signal.aborted, b.signal.aborted, unnamed.signal.aborted]).toEqual([true, false, false]);
  expect(runs.cancel("b")).toBeTrue();
  expect(runs.cancel("c")).toBeFalse();
});

test("a name is one run's until it ends", () => {
  const runs = createRuns();
  const run = runs.start("a");
  expect(() => runs.start("a")).toThrow("already running");
  run.end();
  expect(runs.cancel("a")).toBeFalse();
  const next = runs.start("a");
  run.end();
  next.stop();
  expect(next.signal.aborted).toBeTrue();
  expect(runs.cancel("a")).toBeTrue();
});
