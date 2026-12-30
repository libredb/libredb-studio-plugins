import { describe, expect, test } from "bun:test";
import { Runs } from "../../src/runs";
import { failure } from "../helpers/failure";

const calling = () => new AbortController();

describe("a cancel", () => {
  test("alone stops the run it names and no other", () => {
    const runs = new Runs();
    const [one, other] = [runs.start("one", calling().signal), runs.start("other", calling().signal)];
    expect(runs.cancel("one")).toBe(true);
    expect([one.signal.aborted, other.signal.aborted]).toEqual([true, false]);
  });

  test("behind the caller's own stop finds the run stopped, whether or not it is over", () => {
    const runs = new Runs();
    const caller = calling();
    const run = runs.start("one", caller.signal);
    caller.abort();
    run.end();
    expect(runs.cancel("one")).toBe(true);
  });

  test("sent twice, or before the run let go of its name, is answered the same", () => {
    const runs = new Runs();
    const run = runs.start("one", calling().signal);
    expect(runs.cancel("one")).toBe(true);
    run.end();
    expect(runs.cancel("one")).toBe(true);
  });

  test("of a run that ended by itself, or that nobody started, stops nothing", () => {
    const runs = new Runs();
    runs.start("one", calling().signal).end();
    expect(runs.cancel("one")).toBe(false);
    expect(runs.cancel("never")).toBe(false);
  });

  test("knows the last 64 stopped runs, and a name that is used again is the new run's", () => {
    const runs = new Runs();
    for (let count = 0; count < 65; count += 1) {
      const run = runs.start(`r${count}`, calling().signal);
      runs.cancel(`r${count}`);
      run.end();
    }
    expect([runs.cancel("r0"), runs.cancel("r1")]).toEqual([false, true]);
    runs.start("r1", calling().signal).end();
    expect(runs.cancel("r1")).toBe(false);
  });
});

test("one name runs once at a time", async () => {
  const runs = new Runs();
  runs.start("one", calling().signal);
  expect((await failure(() => runs.start("one", calling().signal))).kind).toBe("refused-before-send");
});

test("a close stops every run, named or not, and admits no other", async () => {
  const runs = new Runs();
  const open = [runs.start("one", calling().signal), runs.start(undefined, calling().signal)];
  runs.close();
  expect(open.map(({ signal }) => signal.aborted)).toEqual([true, true]);
  expect((await failure(() => runs.start("two", calling().signal))).message).toBe("The connection was closed.");
});
