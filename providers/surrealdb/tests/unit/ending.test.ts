/** The end of a call: the first reason stands, and an ended call holds no timer. */
import { expect, spyOn, test } from "bun:test";
import { createEnding } from "../../src/ending";

const call = (deadlineMs = 10_000) => {
  const controller = new AbortController();
  return { controller, ctx: { signal: controller.signal, deadline: Date.now() + deadlineMs } };
};

test("its time ends it", async () => {
  const ending = createEnding(call().ctx, 10);
  await new Promise((resolve) => ending.signal.addEventListener("abort", resolve));
  expect(ending.why).toBe("timeout");
  expect(ending.deadline.getTime()).toBeGreaterThan(Date.now());
});

test("the caller's signal is a cancel before the call's deadline and its time behind it", () => {
  for (const [deadlineMs, why] of [
    [10_000, "cancelled"],
    [-1, "timeout"],
  ] as const) {
    const { controller, ctx } = call(deadlineMs);
    const ending = createEnding(ctx, 1_000);
    controller.abort();
    expect(ending.why).toBe(why);
    expect(ending.signal.aborted).toBe(true);
    ending.over();
  }
});

test("a signal that had aborted ends it at once", () => {
  const { controller, ctx } = call();
  controller.abort();
  expect(createEnding(ctx, 1_000).why).toBe("cancelled");
});

test("a time longer than a timer of the runtime waits does not end it", async () => {
  const ending = createEnding(call().ctx, Number.POSITIVE_INFINITY);
  await Bun.sleep(10);
  expect(ending.why).toBeUndefined();
  expect(Number.isNaN(ending.deadline.getTime())).toBe(false);
  ending.over();
});

test("the end of the call lets go of its timer and of the caller's signal", () => {
  const { ctx } = call();
  const cleared = spyOn(globalThis, "clearTimeout");
  const removed = spyOn(ctx.signal, "removeEventListener");
  createEnding(ctx, 1_000).over();
  expect(cleared).toHaveBeenCalledTimes(1);
  expect(removed).toHaveBeenCalledTimes(1);
  cleared.mockRestore();
});

test("only the first end counts, and none behind the end of the call", () => {
  const first = createEnding(call().ctx, 1_000);
  expect(first.end("cancelled")).toBe(true);
  expect(first.end("timeout")).toBe(false);
  expect(first.why).toBe("cancelled");
  const over = createEnding(call().ctx, 1_000);
  over.over();
  expect(over.end("cancelled")).toBe(false);
  expect(over.signal.aborted).toBe(false);
});
