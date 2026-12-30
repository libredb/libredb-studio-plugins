/**
 * A cached expiring value of one connection, its access token or what it holds of the spreadsheet: served until
 * `earlyMs` before it expires; callers at the same time share one refresh, which runs on its own deadline combined
 * with close(), so no caller's stop fails the others; a failed refresh caches nothing.
 *
 * The clock comes in as an option; there is no module-level state, and one instance belongs to one connection.
 */
import { SheetsError } from "./errors";

/** A value and the instant, in the options' clock, at which it stops being valid. */
export interface Expiring<T> {
  readonly value: T;
  readonly expiresAt: number;
}

export interface RefreshingValueOptions<T> {
  /** Makes the value anew; `signal` fires on close() and once `timeoutMs` have passed. */
  refresh(signal: AbortSignal): Promise<Expiring<T>>;
  /** A cached value is served until expiresAt - earlyMs. */
  readonly earlyMs: number;
  /** The most one refresh takes, whoever waits for it. */
  readonly timeoutMs: number;
  now(): number;
}

export interface RefreshingValue<T> {
  /** The cached value, or the one shared refresh; the caller's own signal ends this caller's wait alone. */
  get(signal: AbortSignal): Promise<T>;
  /** The cached value where it is still valid. */
  held(): T | undefined;
  /** Drops `value` where it is still the cached one, so the next get() makes another. */
  forget(value: T): void;
  /** Ends the refresh, drops the value, and makes every later get() fail. */
  close(): void;
}

export const CLOSED = "The connection was closed.";
export const CANCELLED = "The request was cancelled.";
export const NO_TIME = "The time of this call ran out before Google answered.";

const closedError = (): SheetsError => new SheetsError("connection", CLOSED);

/** What a fired signal ended the wait with: a time that ran out, or a stop. */
export const stopOf = (signal: AbortSignal): SheetsError =>
  signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"
    ? new SheetsError("timeout", NO_TIME)
    : new SheetsError("cancelled", CANCELLED);

/** What ends a request. */
export interface RequestBounds {
  readonly signal: AbortSignal;
  /** When the call it is for must have ended, in epoch milliseconds. */
  readonly deadline: number;
}

/** The signal of a call with its time in it, for a wait that takes no deadline. */
export function signalOf({ signal, deadline }: RequestBounds): AbortSignal {
  const left = deadline - Date.now();
  if (left <= 0) throw new SheetsError("timeout", NO_TIME);
  return AbortSignal.any([signal, AbortSignal.timeout(left)]);
}

/** The shared work, or this caller's own stop, whichever comes first. */
function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(stopOf(signal));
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

  const refresh = async (): Promise<T> => {
    const signal = AbortSignal.any([closer.signal, AbortSignal.timeout(options.timeoutMs)]);
    let fresh: Expiring<T>;
    try {
      fresh = await options.refresh(signal);
    } catch (error) {
      throw closer.signal.aborted ? closedError() : error;
    }
    // A close within a step that takes no signal, such as signing, has dropped the value for good.
    if (closer.signal.aborted) throw closedError();
    cached = fresh;
    return fresh.value;
  };
  const held = (): T | undefined =>
    cached !== null && options.now() < cached.expiresAt - options.earlyMs ? cached.value : undefined;

  return {
    held,
    get(signal) {
      if (closer.signal.aborted) return Promise.reject(closedError());
      const value = held();
      if (value !== undefined) return Promise.resolve(value);
      pending ??= refresh().finally(() => {
        pending = null;
      });
      return untilStopped(pending, signal);
    },
    forget(value) {
      if (cached?.value === value) cached = null;
    },
    close() {
      closer.abort();
      cached = null;
    },
  };
}
