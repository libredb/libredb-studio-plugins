/** The turns: two at once, first come first served, and none for a request that no longer wants one. */
import { expect, test } from "bun:test";
import { createTurns } from "../../src/turns";

const never = new AbortController().signal;

test("a turn that is given back goes to the one that has waited longest", async () => {
  const turns = createTurns(2);
  const first = await turns.take(never, 1_000);
  await turns.take(never, 1_000);
  const order: string[] = [];
  const third = turns.take(never, 1_000).then((give) => (order.push("third"), give));
  const fourth = turns.take(never, 1_000).then((give) => (order.push("fourth"), give));
  await Bun.sleep(5);
  expect(order).toEqual([]);
  first();
  (await third)();
  await fourth;
  expect(order).toEqual(["third", "fourth"]);
});

test("one that waits is refused at its time, and one that is stopped leaves the line", async () => {
  const turns = createTurns(1);
  const give = await turns.take(never, 1_000);
  await expect(turns.take(never, 20)).rejects.toMatchObject({ kind: "timeout" });
  await expect(turns.take(never, 0)).rejects.toMatchObject({ kind: "timeout" });
  const stop = new AbortController();
  const stopped = turns.take(stop.signal, 1_000);
  const next = turns.take(never, 1_000);
  stop.abort();
  await expect(stopped).rejects.toMatchObject({ kind: "cancelled" });
  await expect(turns.take(stop.signal, 1_000)).rejects.toMatchObject({ kind: "cancelled" });
  give();
  (await next)();
  // The line is empty and the turn free, so none was lost to those that left.
  await turns.take(never, 1_000);
});

test("the end of the call's own time is a timeout and no stop", async () => {
  const turns = createTurns(1);
  await turns.take(never, 1_000);
  await expect(turns.take(AbortSignal.timeout(10), 1_000)).rejects.toMatchObject({
    kind: "timeout",
    message: expect.stringContaining("Run it again."),
  });
});
