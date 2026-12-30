/** The runs of a session: that a cancel ends the one it names, and answers in time what became of it. */
import { expect, test } from "bun:test";
import { createRuns } from "../../src/runs";
import type { Stop, StopReason } from "../../src/stop";

/** A stop that records why it was asked and answers `answer`. */
function stopping(answer: Promise<boolean>) {
  const asked: StopReason[] = [];
  const stop = async (reason: StopReason): Promise<boolean> => {
    asked.push(reason);
    return answer;
  };
  return { asked, stop: { stop } as unknown as Stop };
}
const soon = () => Date.now() + 20_000;

test("a cancel ends the run it names, answers what that came to, and knows no other", async () => {
  const runs = createRuns();
  const [first, second] = [stopping(Promise.resolve(true)), stopping(Promise.resolve(false))];
  runs.start("a", first.stop);
  runs.start("b", second.stop);
  expect(await runs.cancel("a", soon())).toBe(true);
  expect(await runs.cancel("b", soon())).toBe(false);
  expect(await runs.cancel("c", soon())).toBe(false);
  expect([first.asked, second.asked]).toEqual([["cancelled"], ["cancelled"]]);
});

test("a name is one run's until it ends, and a run without one is never found", async () => {
  const runs = createRuns();
  const { stop, asked } = stopping(Promise.resolve(true));
  const end = runs.start("a", stop);
  expect(() => runs.start("a", stop)).toThrow("A run of this name is already running");
  end();
  runs.start(undefined, stop)();
  expect(await runs.cancel("a", soon())).toBe(false);
  const later = stopping(Promise.resolve(true));
  runs.start("a", later.stop);
  end();
  expect(await runs.cancel("a", soon())).toBe(true);
  expect([asked, later.asked]).toEqual([[], ["cancelled"]]);
});

test("a cancel whose end is not known shortly before its own deadline answers false", async () => {
  const runs = createRuns();
  runs.start("a", stopping(new Promise(() => undefined)).stop);
  const started = performance.now();
  expect(await runs.cancel("a", Date.now() + 700)).toBe(false);
  expect(performance.now() - started).toBeLessThan(600);
});

test("the end of a session ends every run, named or not, and waits no longer than a moment", async () => {
  const runs = createRuns();
  const [named, nameless, stuck] = [true, true, undefined].map((answer) =>
    stopping(answer === undefined ? new Promise(() => undefined) : Promise.resolve(answer)),
  );
  runs.start("a", named!.stop);
  runs.start(undefined, nameless!.stop);
  runs.start("over", stopping(Promise.resolve(true)).stop)();
  await runs.endAll();
  expect([named!.asked, nameless!.asked]).toEqual([["cancelled"], ["cancelled"]]);
  runs.start("stuck", stuck!.stop);
  const started = performance.now();
  await runs.endAll();
  expect(performance.now() - started).toBeWithin(1_900, 3_000);
});
