/** Waiting that a stopped call ends at once. */
import { stopped } from "./errors";

/** Settles after `ms`. @throws {HiveError} As soon as `signal` stops the call. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return unlessStopped(new Promise((resolve) => setTimeout(resolve, ms)), signal);
}

/** What `work` answers. @throws {HiveError} As soon as `signal` stops the call; `work` then goes on by itself. */
export function unlessStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(stopped(signal));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
