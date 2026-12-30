/** A value that callers share: its request ends by itself, and at the close, so none waits for a silent server. */
import { expect, test } from "bun:test";
import { sharedValue } from "../../src/refresh";

/** A request that is never answered and ends with its signal alone. */
const silent = (signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
const never = new AbortController().signal;

test("a request nobody answers ends after its time, and the next caller has one of its own", async () => {
  let asked = 0;
  const shared = sharedValue((signal) => {
    asked += 1;
    return asked === 1 ? silent(signal) : Promise.resolve(asked);
  }, 20);
  await expect(shared.get(never)).rejects.toMatchObject({ name: "TimeoutError" });
  expect(await shared.get(never)).toBe(2);
});

test("a close ends the request that is out", async () => {
  let isEnded = false;
  const shared = sharedValue((signal) => silent(signal).finally(() => (isEnded = true)), 60_000);
  const waiting = shared.get(never).catch(() => "ended");
  shared.close();
  expect(await waiting).toBe("ended");
  expect(isEnded).toBe(true);
});
