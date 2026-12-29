/** A stop whose task does not end: how long it is looked at, and what is said then. */
import { expect, jest, test } from "bun:test";
import { pauses, stopTask } from "../../src/stop";
import { NOT_ALLOWED, scripted } from "../helpers/scripted";

test("the pauses grow from 10 ms to half a second", () => {
  const first: number[] = [];
  for (const pause of pauses()) {
    first.push(pause);
    if (first.length === 14) break;
  }
  expect(first.slice(0, 3)).toEqual([10, 15, 22.5]);
  expect(first.at(-1)).toBe(500);
});

test("a task that is not over in ten seconds may still be carried out, and one cancel was sent", async () => {
  jest.useFakeTimers();
  try {
    const { send, routes } = scripted({ cancelTask: {}, task: { uid: 3, status: "processing" } });
    const bounds: number[] = [];
    const after = (ms: number) => (bounds.push(ms), send);
    const said = stopTask({ uid: 3, after, shows: (text) => text }).then(
      () => "over",
      ({ kind, message }) => `${kind}: ${message}`,
    );
    // Far more than the ten seconds, so an end that never comes would show.
    for (let turn = 0; turn < 5_000; turn += 1) {
      jest.advanceTimersByTime(10);
      // oxlint-disable-next-line no-await-in-loop -- lets the answers that are ready be read.
      await Promise.resolve();
    }
    expect(await said).toBe("cancelled: Task 3 may still be carried out. Ask for it with tasks.");
    // About one look each half second for ten seconds, behind the quick ones.
    expect(routes().length).toBeGreaterThan(20);
    expect(routes().length).toBeLessThan(40);
    expect(routes().filter((route) => route === "cancelTask")).toHaveLength(1);
    expect(new Set(bounds)).toEqual(new Set([5_000]));
  } finally {
    jest.useRealTimers();
  }
});

test("a key that may not read tasks is asked once, and the sentence names what it may not do", async () => {
  const { send, routes } = scripted({ cancelTask: {}, task: NOT_ALLOWED({ route: "task", task: 3 }) });
  await expect(stopTask({ uid: 3, after: () => send, shows: (text) => text })).rejects.toMatchObject({
    kind: "cancelled",
    message: "This key may not read tasks, so task 3 may still be carried out.",
  });
  expect(routes()).toEqual(["cancelTask", "task"]);
});
