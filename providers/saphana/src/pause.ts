/** Waiting that a stopped call ends at once. */
import { stopped } from "./errors";

/** What `work` answers. @throws {HanaError} As soon as `signal` stops the call; `work` then goes on by itself. */
export function unlessStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(stopped(signal));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
