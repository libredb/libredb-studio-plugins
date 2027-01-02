/** The names of the runs: a cancel ends the run it names and no other. */
import { expect, test } from "bun:test";
import { createRuns } from "../../src/runs";
import { createStop } from "../../src/stop";

const stop = () => createStop({ deadline: Date.now() + 60_000, signal: new AbortController().signal });

test("a cancel ends the run of its name, once it is there and until it is over", () => {
  const runs = createRuns();
  const [one, two] = [stop(), stop()];
  const ended = runs.start("one", one);
  runs.start("two", two);
  expect(() => runs.start("one", stop())).toThrow("already running on this connection. Nothing was sent.");
  expect([runs.cancel("one"), one.reason, two.reason]).toEqual([true, "cancelled", undefined]);
  ended();
  expect(runs.cancel("one")).toBe(false);
  // The name is free, and the end of the former run does not take it from the new one.
  const again = stop();
  runs.start("one", again);
  ended();
  expect([runs.cancel("one"), again.reason]).toEqual([true, "cancelled"]);
  for (const each of [one, two, again]) each.over();
});

test("a run without a name is one of its own", () => {
  const runs = createRuns();
  const [one, two] = [stop(), stop()];
  runs.start(undefined, one)();
  runs.start(undefined, two);
  expect(runs.cancel("undefined")).toBe(false);
  for (const each of [one, two]) each.over();
});
