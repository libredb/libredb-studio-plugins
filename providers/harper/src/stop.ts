/**
 * How one run ends before its time. A cancel, the end of the call and the end of the statement's time all ask for the
 * same stop, which runs once. Harper has no request that ends a statement, so a stop only ends what this side does: a
 * read at once, and a write until it is sent (client.ts).
 */
export type StopReason = "cancelled" | "timeout";

export interface Stop {
  readonly signal: AbortSignal;
  /** Why the run was stopped, or undefined where nothing stopped it. */
  readonly reason: StopReason | undefined;
  /** The run is over; `stopped` says whether a stop was its end. */
  over(stopped: boolean): void;
  /** Ends the run, and answers whether that was its end. */
  stop(reason: StopReason): Promise<boolean>;
}

export function createStop(): Stop {
  const controller = new AbortController();
  const ended = Promise.withResolvers<boolean>();
  let reason: StopReason | undefined;
  let isOver = false;
  return {
    signal: controller.signal,
    get reason() {
      return reason;
    },
    over(stopped) {
      isOver = true;
      ended.resolve(stopped);
    },
    stop(asked) {
      if (reason === undefined && !isOver) {
        reason = asked;
        controller.abort();
      }
      return ended.promise;
    },
  };
}
