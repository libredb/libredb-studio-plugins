/**
 * A value of one connection that is asked for once and served until it is let go: the access token, whose life no
 * answer states. Concurrent callers share one request, which runs on its own deadline combined with close(), so no
 * caller's abort fails the others; a failed one keeps nothing.
 */
import { TransportFailure } from "./transport-failures";

export interface SharedValue<T> {
  /** The held value, or the one shared request; this caller's own abort rejects only this caller. */
  get(signal: AbortSignal): Promise<T>;
  /** Lets go of the value where it is `value`, one the server no longer takes, so the next get() asks for another. */
  drop(value: T): void;
  /** Ends the request, drops the value, and refuses every later get(). */
  close(): void;
}

const CLOSED = "The connection was closed before the request was sent";

/** The shared work, or this caller's own abort as the SDK's transport reports one, whichever comes first. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const { reason } = signal;
      const timedOut = reason instanceof DOMException && reason.name === "TimeoutError";
      reject(
        timedOut
          ? new TransportFailure("timeout", "The request did not finish within its time limit", true)
          : new TransportFailure("aborted", "The request was cancelled", true),
      );
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function sharedValue<T>(ask: (signal: AbortSignal) => Promise<T>, timeoutMs: number): SharedValue<T> {
  const closer = new AbortController();
  let held: { readonly value: T } | undefined;
  let pending: Promise<T> | undefined;

  const request = async (): Promise<T> => {
    try {
      const value = await ask(AbortSignal.any([closer.signal, AbortSignal.timeout(timeoutMs)]));
      held = { value };
      return value;
    } finally {
      pending = undefined;
    }
  };

  return {
    get(signal) {
      if (closer.signal.aborted) return Promise.reject(new TransportFailure("aborted", CLOSED, true));
      if (held !== undefined) return Promise.resolve(held.value);
      pending ??= request();
      return untilAborted(pending, signal);
    },
    drop(value) {
      if (held?.value === value) held = undefined;
    },
    close() {
      closer.abort();
      held = undefined;
    },
  };
}
