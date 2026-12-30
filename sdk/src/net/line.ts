/**
 * A line in front of a bounded number of places, first come first served.
 *
 * It is for results that are read over several requests, or that hold a request while their rows wait. Such a result
 * takes a place before its first request and leaves it at its end, and there are as many places as sockets. So the one
 * that is being read never waits for a socket which the others hold, while they in turn wait for it to end.
 *
 * A transport has a line of its own for its sockets, but one request leaves it as soon as its body ended, and a request
 * enters it as it is written. A caller that must know when its turn comes, to state what is left of its time, enters
 * this one first.
 */

/** A place that somebody has. */
export interface Turn {
  /** Whether it had to wait for another one to leave. */
  readonly waited: boolean;
  /** Gives the place to the next in the line. Only the first call does anything. */
  leave(): void;
}

export interface Line {
  /** Answers once there is a place. Rejects with the signal's reason where that aborts first; no place is taken then. */
  enter(signal: AbortSignal): Promise<Turn>;
}

/**
 * @throws {RangeError} For `places` that is no whole number of at least one.
 */
export function createLine(places: number): Line {
  if (!Number.isSafeInteger(places) || places < 1) throw new RangeError(`a line needs a place, not ${places}`);
  let free = places;
  const waiting: (() => void)[] = [];

  const turn = (waited: boolean): Turn => {
    let left = false;
    return {
      waited,
      leave() {
        if (left) return;
        left = true;
        const next = waiting.shift();
        if (next === undefined) free += 1;
        else next();
      },
    };
  };

  return {
    async enter(signal) {
      signal.throwIfAborted();
      if (free > 0) {
        free -= 1;
        return turn(false);
      }
      return new Promise((resolve, reject) => {
        const come = (): void => {
          signal.removeEventListener("abort", give);
          resolve(turn(true));
        };
        const give = (): void => {
          waiting.splice(waiting.indexOf(come), 1);
          reject(signal.reason as Error);
        };
        waiting.push(come);
        signal.addEventListener("abort", give, { once: true });
      });
    },
  };
}
