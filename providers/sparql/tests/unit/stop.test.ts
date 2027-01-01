/** What ends the requests of a call: the first of a cancel, the call and its time, and nothing that is left behind. */
import { expect, test } from "bun:test";
import { createStop } from "../../src/stop";

const call = (ms: number) => {
  const controller = new AbortController();
  return { controller, ctx: { deadline: Date.now() + ms, signal: controller.signal } };
};
const named = (signal: AbortSignal) => (signal.reason as DOMException).name;

test("the first reason stays, and a timeout is one the transport knows", () => {
  const { controller, ctx } = call(60_000);
  const stop = createStop(ctx, 5_000);
  expect([stop.callMs, stop.reason, stop.signal.aborted]).toEqual([5_000, undefined, false]);
  stop.stop("timeout");
  stop.stop("cancelled");
  controller.abort();
  expect([stop.reason, named(stop.signal)]).toEqual(["timeout", "TimeoutError"]);
  stop.over();
});

test("the end of the call is a cancel before its deadline and a timeout behind it", () => {
  const { controller, ctx } = call(60_000);
  const cancelled = createStop(ctx);
  controller.abort();
  expect([cancelled.reason, named(cancelled.signal)]).toEqual(["cancelled", "AbortError"]);
  expect(createStop(ctx).reason).toBe("cancelled");
  const late = call(-1);
  expect(createStop(late.ctx).reason).toBe("timeout");
  late.controller.abort();
  expect(createStop(late.ctx)).toMatchObject({ reason: "timeout", callMs: 0 });
});

test("a call that is over stops nothing", async () => {
  const { controller, ctx } = call(60_000);
  const stop = createStop(ctx, 20);
  stop.over();
  await Bun.sleep(60);
  controller.abort();
  expect(stop.reason).toBeUndefined();
});
