/**
 * An access token that is asked for when it is needed, and again before its end. Callers that come together share one
 * request, which runs within its own time, so no caller's cancel fails the others. A request that failed leaves nothing
 * behind.
 */
import { TransportFailure } from "./transport-failures";

export interface Renewed {
  readonly token: string;
  /** When another one is asked for. */
  readonly renewAt: number;
}

export interface Refreshing {
  /** The token that is held, or the one being asked for. A caller whose `signal` fires stops waiting. */
  get(signal: AbortSignal): Promise<string>;
  /** Lets go of `token`, where it is the one that is held. */
  drop(token: string): void;
  close(): void;
}

const REFRESH_MS = 30_000;
const CLOSED = "The connection was closed before the request was sent.";

/** `work`, or the stop of this caller alone, whichever comes first. */
async function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const stopped = Promise.withResolvers<never>();
  const stop = (): void => {
    const isLate = signal.reason instanceof DOMException && signal.reason.name === "TimeoutError";
    stopped.reject(
      isLate
        ? new TransportFailure("timeout", "The token did not come in time")
        : new TransportFailure("aborted", "The request was cancelled"),
    );
  };
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([work, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export function createRefreshing(ask: (signal: AbortSignal) => Promise<Renewed>): Refreshing {
  const closer = new AbortController();
  let held: Renewed | undefined;
  let pending: Promise<string> | undefined;

  const refresh = async (): Promise<string> => {
    try {
      const fresh = await ask(AbortSignal.any([closer.signal, AbortSignal.timeout(REFRESH_MS)]));
      held = fresh;
      return fresh.token;
    } finally {
      pending = undefined;
    }
  };

  return {
    async get(signal) {
      if (closer.signal.aborted) throw new TransportFailure("aborted", CLOSED);
      if (held !== undefined && Date.now() < held.renewAt) return held.token;
      pending ??= refresh();
      return untilStopped(pending, signal);
    },
    drop(token) {
      if (held?.token === token) held = undefined;
    },
    close() {
      closer.abort();
      held = undefined;
    },
  };
}
