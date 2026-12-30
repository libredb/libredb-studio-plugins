/** A time the package waits for, made short, so a test of what comes behind it does not wait as long. */
import { spyOn } from "bun:test";

/** While `work` runs, a timer of exactly `ms` fires after 30 ms; every other one keeps its time. */
export async function hastened<T>(ms: number, work: () => Promise<T>): Promise<T> {
  const real = globalThis.setTimeout;
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, after?: number) =>
    real(run, after === ms ? 30 : after)) as never);
  try {
    return await work();
  } finally {
    spy.mockRestore();
  }
}
