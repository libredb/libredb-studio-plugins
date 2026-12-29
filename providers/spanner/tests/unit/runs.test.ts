/** The register of runs: who ends a run, what is told, and that no name and no timer is left. */
import { expect, spyOn, test } from "bun:test";
import { MAX_RUNNING, RUN_SENTENCES, Runs, StoppedRun, stoppedRun } from "../../src/runs";

const settle = () => Bun.sleep(1);

test("four runs are open at once, and one name is held once", async () => {
  const runs = new Runs();
  const open = Array.from({ length: MAX_RUNNING }, (_, at) => runs.start(`r${at}`));
  expect(() => runs.start("another")).toThrow(RUN_SENTENCES.tooMany);
  open[0]?.over({ stopped: false });
  await settle();
  expect(() => runs.start("r1")).toThrow(RUN_SENTENCES.sameName);
  runs.start("r0");
});

test("a cancel ends the run it names and no other, and all who ask are told the same", async () => {
  const runs = new Runs();
  const [one, two] = [runs.start("one"), runs.start("two")];
  const asked = [runs.cancel("one"), runs.cancel("one")];
  expect(one.stopping.aborted).toBe(true);
  expect(two.stopping.aborted).toBe(false);
  one.over({ stopped: true });
  expect(await Promise.all(asked)).toEqual([true, true]);
  // Studio sends the cancel behind the signal of the call, so the run may be over by then.
  await settle();
  expect(await runs.cancel("one")).toBe(true);
  expect(await runs.cancel("nobody")).toBe(false);
  two.over({ stopped: false });
  await settle();
  expect(await runs.cancel("two")).toBe(false);
  expect(runs.size).toBe(0);
});

test("a run that ended before its stop was not stopped", async () => {
  const run = new Runs().start("r");
  run.over({ stopped: false });
  run.over({ stopped: true });
  run.stop("cancel");
  expect(run.cause).toBeUndefined();
  expect(await run.settled).toEqual({ stopped: false });
});

test("an end that is not known in time is told as that, and the run counts until it is known", async () => {
  const runs = new Runs(10);
  const run = runs.start("slow");
  run.late = "It may still be ending.";
  expect(await runs.cancel("slow")).toBe(false);
  expect(await run.settled).toEqual({ stopped: false, sentence: "It may still be ending.", isLate: true });
  await settle();
  expect(runs.size).toBe(1);
  expect(await runs.cancel("slow")).toBe(false);
  // The name is free, and the first run's end does not take it from the second.
  const next = runs.start("slow");
  run.over({ stopped: true });
  await settle();
  expect(() => runs.start("slow")).toThrow(RUN_SENTENCES.sameName);
  next.over({ stopped: false });
});

test("no timer of a stop is left once the end is known", async () => {
  const set = spyOn(globalThis, "setTimeout");
  const clear = spyOn(globalThis, "clearTimeout");
  try {
    const run = new Runs(60_000).start("r");
    run.stop("time");
    const [timer] = set.mock.results.map(({ value }) => value as unknown);
    run.over({ stopped: true });
    expect(timer).toBeDefined();
    expect(clear.mock.calls.map(([each]) => each as unknown)).toContain(timer);
  } finally {
    set.mockRestore();
    clear.mockRestore();
  }
});

test("a close stops every run, waits for their ends, and lets none start", async () => {
  const runs = new Runs();
  const run = runs.start("r");
  void run.ended.then(() => undefined);
  run.stopping.addEventListener("abort", () => setTimeout(() => run.over({ stopped: true }), 5));
  await runs.close();
  expect(run.cause).toBe("close");
  expect(() => runs.start(undefined)).toThrow(RUN_SENTENCES.closed);
});

test("the names of stopped runs are kept to a number", async () => {
  const runs = new Runs();
  for (let nth = 0; nth < 70; nth += 1) {
    const run = runs.start(`r${nth}`);
    run.stop("cancel");
    run.over({ stopped: true });
    // oxlint-disable-next-line no-await-in-loop -- one run after the other.
    await settle();
  }
  expect(await runs.cancel("r0")).toBe(false);
  expect(await runs.cancel("r69")).toBe(true);
});

test("many runs that are still ending let no other start", async () => {
  const runs = new Runs(0);
  for (let nth = 0; nth < 64; nth += 1) {
    runs.start(undefined).stop("cancel");
    // oxlint-disable-next-line no-await-in-loop -- one run after the other.
    await settle();
  }
  expect(() => runs.start(undefined)).toThrow(RUN_SENTENCES.tooManyBehind);
});

test("a stopped run carries its end", () => {
  const error = stoppedRun(true, "It was cancelled.");
  expect(error).toBeInstanceOf(StoppedRun);
  expect(error.ending).toEqual({ stopped: true, sentence: "It was cancelled." });
});

test("a close waits for a run whose end was told as not known", async () => {
  const runs = new Runs(50);
  const run = runs.start("r");
  run.stop("cancel");
  expect((await run.settled).isLate).toBe(true);
  await settle();
  let isOver = false;
  setTimeout(() => {
    isOver = true;
    run.over({ stopped: true });
  }, 20);
  await runs.close();
  expect(isOver).toBe(true);
});

test("a cancel is answered for the last run of its name, not for a stopped one before it", async () => {
  const runs = new Runs();
  const first = runs.start("r");
  first.stop("cancel");
  first.over({ stopped: true });
  await settle();
  runs.start("r").over({ stopped: false });
  await settle();
  expect(await runs.cancel("r")).toBe(false);
});
