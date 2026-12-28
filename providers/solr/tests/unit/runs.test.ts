/** The runs a cancel finds by name. */
import { expect, test } from "bun:test";
import { createRuns } from "../../src/runs";

test("a cancel ends the run it names and no other, and tells the search that was out", () => {
  const runs = createRuns();
  const [a, b, unnamed] = [runs.start("a"), runs.start("b"), runs.start(undefined)];
  a.searches({ collection: "products", uuid: "u1" });
  expect(runs.cancel("a")).toEqual({ search: { collection: "products", uuid: "u1" } });
  expect([a.signal.aborted, b.signal.aborted, unnamed.signal.aborted]).toEqual([true, false, false]);
  expect(runs.cancel("b")).toEqual({ search: undefined });
  expect(runs.cancel("c")).toBeUndefined();
});

test("a search that was answered is told to no cancel", () => {
  const runs = createRuns();
  const run = runs.start("a");
  run.searches({ collection: "products", uuid: "u1" });
  run.searches(undefined);
  expect(runs.cancel("a")).toEqual({ search: undefined });
});

test("a name is one run's until it ends", () => {
  const runs = createRuns();
  const run = runs.start("a");
  expect(() => runs.start("a")).toThrow("already running");
  run.end();
  expect(runs.cancel("a")).toBeUndefined();
  const next = runs.start("a");
  run.end();
  next.stop();
  expect(next.signal.aborted).toBeTrue();
  expect(runs.cancel("a")).toBeDefined();
});
