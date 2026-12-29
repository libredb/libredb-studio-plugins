/**
 * A cached expiring value for one connection, the access token of a service principal: served until earlyMs before it
 * expires; concurrent callers share one refresh, which runs on its own 30-second deadline combined with close(), so no
 * caller's abort fails the others; a failed refresh caches nothing.
 *
 * The clock and the deadline come in as options; there is no module-level state, and one instance belongs to one
 * connection.
 *
 * A copy of the BigQuery package's, with a value the server refused dropped before its time.
 */
import { TransportFailure } from "./transport-failures";

/** A value and the instant, in the options' clock, at which it stops being valid. */
export interface Expiring<T> {
  readonly value: T;
  readonly expiresAt: number;
}

export interface RefreshingValueOptions<T> {
  /** Asks for a fresh value; `signal` aborts on close() or after the 30-second deadline. */
  refresh(signal: AbortSignal): Promise<Expiring<T>>;
  /** A cached value is served until expiresAt - earlyMs. */
  readonly earlyMs: number;
  now(): number;
  timeoutSignal(ms: number): AbortSignal;
  readonly sentences: { readonly closed: string };
}

export interface RefreshingValue<T> {
  /** The cached value, or the one shared refresh; this caller's own abort rejects only this caller, with the SDK transport's two stop sentences. */
  get(signal: AbortSignal): Promise<T>;
  /** Aborts the refresh, drops the value, and makes every later get() reject with TransportFailure("aborted", sentences.closed). */
  close(): void;
  /** Drops the cached value where it is `value`, one the server no longer takes, so the next get() asks for another. */
  drop(value: T): void;
}

/** The shared refresh runs on its own deadline, so no single caller's abort fails the others waiting on it. */
const REFRESH_TIMEOUT_MS = 30_000;

/** The shared work, or this caller's own abort as the SDK transport reports one, whichever comes first. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"
          ? new TransportFailure("timeout", "The request did not finish within its time limit")
          : new TransportFailure("aborted", "The request was cancelled"),
      );
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    const release = () => signal.removeEventListener("abort", onAbort);
    work.then(
      (value) => {
        release();
        resolve(value);
      },
      (error: unknown) => {
        release();
        reject(error);
      },
    );
  });
}

export function createRefreshingValue<T>(options: RefreshingValueOptions<T>): RefreshingValue<T> {
  const closer = new AbortController();
  let cached: Expiring<T> | null = null;
  let pending: Promise<T> | null = null;

  const refresh = async (signal: AbortSignal): Promise<T> => {
    const fresh = await options.refresh(signal);
    cached = fresh;
    return fresh.value;
  };

  return {
    get(signal) {
      if (closer.signal.aborted) return Promise.reject(new TransportFailure("aborted", options.sentences.closed));
      if (cached !== null && options.now() < cached.expiresAt - options.earlyMs) return Promise.resolve(cached.value);
      pending ??= refresh(AbortSignal.any([closer.signal, options.timeoutSignal(REFRESH_TIMEOUT_MS)])).finally(() => {
        pending = null;
      });
      return untilAborted(pending, signal);
    },
    drop(value) {
      if (cached?.value === value) cached = null;
    },
    close() {
      closer.abort();
      cached = null;
    },
  };
}
