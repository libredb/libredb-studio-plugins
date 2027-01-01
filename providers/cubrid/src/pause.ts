/** Waiting that a stopped call, or a time, ends at once. */
import { stopped } from "./errors";

/** What `work` answers. @throws What `why` says, as soon as `signal` stops the call; `work` then goes on by itself. */
export function unlessStopped<T>(work: Promise<T>, signal: AbortSignal, why = stopped): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(why(signal));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Waits for `work`, which never fails, and no longer than `ms`; behind that it goes on by itself. */
export async function forAtMost(ms: number, work: Promise<void>): Promise<void> {
  // What is left of a time has a part of a millisecond too, which Node.js refuses.
  const time = AbortSignal.timeout(Math.ceil(ms));
  try {
    await unlessStopped(work, time);
  } catch {
    // Its time is over.
  }
}
