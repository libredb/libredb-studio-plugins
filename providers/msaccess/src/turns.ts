/**
 * The turns of the readers. A turn is taken before a file is opened and given back when its reader is really gone, first
 * come first served.
 */
import { cancelled, noTurn } from "./errors";

export interface Turns {
  /** Waits for a turn at most `ms`, and answers what gives it back. */
  take(signal: AbortSignal, ms: number): Promise<() => void>;
}

/** Why `signal` ended a request: its time, where the host's own clock did, or a stop. */
export function stopOf(signal: AbortSignal, late: () => Error): Error {
  return (signal.reason as Error | undefined)?.name === "TimeoutError" ? late() : cancelled();
}

export function createTurns(most: number): Turns {
  let free = most;
  const waiting: (() => void)[] = [];
  const give = (): void => {
    const next = waiting.shift();
    if (next === undefined) free += 1;
    else next();
  };
  return {
    take(signal, ms) {
      if (signal.aborted) return Promise.reject(stopOf(signal, noTurn));
      if (ms <= 0) return Promise.reject(noTurn());
      if (free > 0) {
        free -= 1;
        return Promise.resolve(give);
      }
      return new Promise((resolve, reject) => {
        const settle = (): void => {
          clearTimeout(timer);
          signal.removeEventListener("abort", stopped);
        };
        const leave = (error: Error): void => {
          settle();
          waiting.splice(waiting.indexOf(turn), 1);
          reject(error);
        };
        const turn = (): void => {
          settle();
          resolve(give);
        };
        const stopped = (): void => leave(stopOf(signal, noTurn));
        const timer = setTimeout(() => leave(noTurn()), ms);
        signal.addEventListener("abort", stopped, { once: true });
        waiting.push(turn);
      });
    },
  };
}
