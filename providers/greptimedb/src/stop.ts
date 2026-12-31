/**
 * How one statement of the editor ends before its time. A cancel, the end of the call and the end of the statement's
 * time all ask for the same stop, which runs once and closes the connection. The server has no other way: every
 * statement over HTTP has the same number in its list of processes.
 *
 * A read that is still computed may go on on the server for some time, and changes nothing. A write is not undone: an
 * INSERT or a DELETE keeps the rows it changed by then, and a CREATE, ALTER or DROP is carried out. So a stop says that
 * it ended a statement only where that is known.
 */
export type StopReason = "cancelled" | "timeout";

export interface Stop {
  /** Closes the statement's connection, or keeps it from being sent. */
  readonly signal: AbortSignal;
  /** Why the run was stopped, or undefined where nothing stopped it. */
  readonly reason: StopReason | undefined;
  /** Whether its rows are coming, so that closing it is its end. */
  readonly isReading: boolean;
  reading(): void;
  /** The run is over; `stopped` says whether a stop was its end. */
  over(stopped: boolean): void;
  /** Ends the run, and answers whether that was its end. */
  stop(reason: StopReason): Promise<boolean>;
}

export function createStop(): Stop {
  const controller = new AbortController();
  const ended = Promise.withResolvers<boolean>();
  let phase: "sent" | "reading" | "over" = "sent";
  let reason: StopReason | undefined;
  return {
    signal: controller.signal,
    get reason() {
      return reason;
    },
    get isReading() {
      return phase === "reading";
    },
    reading() {
      phase = "reading";
    },
    over(stopped) {
      phase = "over";
      ended.resolve(stopped);
    },
    stop(asked) {
      if (reason !== undefined || phase === "over") return ended.promise;
      reason = asked;
      controller.abort();
      // Nobody may be reading the rows now, so no failure of a read will tell this end.
      if (phase === "reading") ended.resolve(true);
      return ended.promise;
    },
  };
}
