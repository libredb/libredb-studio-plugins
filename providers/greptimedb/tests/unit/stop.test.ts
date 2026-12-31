/** The stop of one statement: that it is asked once, and when it says that it ended the run. */
import { expect, test } from "bun:test";
import { createStop } from "../../src/stop";

/** What a promise came to by now, or "open". */
const now = (told: Promise<boolean>): Promise<boolean | "open"> =>
  Promise.race([told, new Promise<"open">((resolve) => setTimeout(() => resolve("open"), 5))]);

test("a stop closes the connection once, and tells what the end of the run was", async () => {
  for (const stopped of [true, false]) {
    const stop = createStop();
    let aborted = 0;
    stop.signal.addEventListener("abort", () => {
      aborted += 1;
    });
    const told = stop.stop("cancelled");
    const again = stop.stop("timeout");
    expect([stop.signal.aborted, stop.reason, aborted]).toEqual([true, "cancelled", 1]);
    expect(await now(told)).toBe("open");
    stop.over(stopped);
    expect(await Promise.all([told, again, stop.stop("timeout")])).toEqual([stopped, stopped, stopped]);
    expect(stop.reason).toBe("cancelled");
  }
});

test("a stop of rows that are coming is their end, though nobody reads them", async () => {
  const stop = createStop();
  expect(stop.isReading).toBe(false);
  stop.reading();
  expect(stop.isReading).toBe(true);
  expect(await now(stop.stop("timeout"))).toBe(true);
  stop.over(false);
  expect(await stop.stop("cancelled")).toBe(true);
});

test("a stop behind the end changes nothing", async () => {
  const stop = createStop();
  stop.over(false);
  expect(await stop.stop("cancelled")).toBe(false);
  expect([stop.signal.aborted, stop.reason, stop.isReading]).toEqual([false, undefined, false]);
});
