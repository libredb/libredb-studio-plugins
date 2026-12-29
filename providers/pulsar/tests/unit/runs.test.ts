/** The named runs of a session: a cancel reaches its own run, and an ended run's name is free again. */
import { expect, test } from "bun:test";
import { createRuns } from "../../src/runs";

test("a cancel ends the run it names, for as long as the run lasts", () => {
  const runs = createRuns();
  const [run, unnamed] = [runs.start("a"), runs.start(undefined)];
  expect(runs.cancel("b")).toBe(false);
  expect(runs.cancel("a")).toBe(true);
  expect([run.signal.aborted, unnamed.signal.aborted]).toEqual([true, false]);
  expect(() => runs.start("a")).toThrow("already running");
  run.end();
  expect(runs.cancel("a")).toBe(false);
});

test("a run that ends twice does not end the next one of its name", () => {
  const runs = createRuns();
  const first = runs.start("a");
  first.end();
  const second = runs.start("a");
  first.end();
  expect(runs.cancel("a")).toBe(true);
  expect(second.signal.aborted).toBe(true);
  expect(first.signal.aborted).toBe(false);
});

test("a run stops itself without a name", () => {
  const run = createRuns().start(undefined);
  run.stop();
  expect(run.signal.aborted).toBe(true);
});
