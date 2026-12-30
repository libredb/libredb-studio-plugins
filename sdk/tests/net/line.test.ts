/** A line in front of a bounded number of places: who gets one, in which order, and who gives up. */
import { expect, test } from "bun:test";
import { createLine } from "@libredb/provider-sdk/net";

const never = new AbortController().signal;

test("takes as many as there are places, and then the first who waits", async () => {
  const line = createLine(2);
  const [first, second] = [await line.enter(never), await line.enter(never)];
  expect([first.waited, second.waited]).toEqual([false, false]);
  const order: string[] = [];
  const third = line.enter(never).then((turn) => (order.push("third"), turn));
  const fourth = line.enter(never).then((turn) => (order.push("fourth"), turn));
  second.leave();
  second.leave();
  const turn = await third;
  expect(turn.waited).toBe(true);
  expect(order).toEqual(["third"]);
  first.leave();
  await fourth;
  expect(order).toEqual(["third", "fourth"]);
});

test("one that gives up takes no place, waiting or not", async () => {
  const line = createLine(1);
  const reason = new Error("given up");
  await expect(line.enter(AbortSignal.abort(reason))).rejects.toBe(reason);
  const first = await line.enter(never);
  const call = new AbortController();
  const given = line.enter(call.signal);
  const next = line.enter(never);
  call.abort(reason);
  await expect(given).rejects.toBe(reason);
  first.leave();
  expect((await next).waited).toBe(true);
});

test("one that gives up behind another takes nothing from it", async () => {
  const line = createLine(1);
  const first = await line.enter(never);
  const call = new AbortController();
  const second = line.enter(never);
  const third = line.enter(call.signal);
  call.abort();
  await expect(third).rejects.toThrow();
  first.leave();
  (await second).leave();
  expect((await line.enter(never)).waited).toBe(false);
});

test("an abort after the turn came changes nothing", async () => {
  const line = createLine(1);
  const first = await line.enter(never);
  const call = new AbortController();
  const second = line.enter(call.signal);
  const third = line.enter(never);
  first.leave();
  const turn = await second;
  call.abort();
  turn.leave();
  expect((await third).waited).toBe(true);
});

test("a result that keeps its place goes on while every other one waits for it", async () => {
  const line = createLine(2);
  const reading = await line.enter(never);
  const held = await line.enter(never);
  let came = false;
  const next = line.enter(never).then((turn) => ((came = true), turn));
  // Its second and third request need no place: it has one.
  for (let request = 0; request < 2; request += 1) await Promise.resolve();
  expect(came).toBe(false);

  reading.leave();
  (await next).leave();
  held.leave();
  expect((await line.enter(never)).waited).toBe(false);
});

test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("a line of %p places is refused", (places) => {
  expect(() => createLine(places)).toThrow(RangeError);
});
