/** The named runs of a session: a cancel reaches its own run, and an ended run's name is free again. */
import { expect, test } from "bun:test";
import { createRuns } from "../../src/runs";

test("a cancel aborts the run it names, and an ended run is gone, also when it failed", async () => {
  const runs = createRuns();
  const signals: AbortSignal[] = [];
  const wait = Promise.withResolvers<void>();
  const run = runs.track("a", async (signal) => {
    signals.push(signal);
    await wait.promise;
  });
  const other = runs.track(undefined, async (signal) => {
    signals.push(signal);
    await wait.promise;
  });
  expect(runs.cancel("b")).toBe(false);
  expect(runs.cancel("a")).toBe(true);
  expect(signals.map(({ aborted }) => aborted)).toEqual([true, false]);
  await expect(runs.track("a", async () => 1)).rejects.toThrow("already running");
  wait.resolve();
  await Promise.all([run, other]);
  await expect(runs.track("a", () => Promise.reject(new Error("failed")))).rejects.toThrow("failed");
  expect(runs.cancel("a")).toBe(false);
});
