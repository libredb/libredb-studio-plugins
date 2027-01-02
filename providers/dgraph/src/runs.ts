/**
 * The runs of one session by the name Studio gave each, so a cancel ends the run it names and no other. A run lasts
 * until its result is closed. A run without a name goes on all the same and cannot be cancelled by one.
 *
 * A cancel closes the run's connection, and Dgraph ends a query whose connection is closed: at once while it looks for
 * nodes, and where it is already writing an answer, with the end of that. So a cancel of a run that is there is the end
 * of its query.
 */
import { notSent } from "./errors";
import type { Stop } from "./stop";

export interface Runs {
  /** Keeps the run under its name, and answers what lets go of the name. */
  start(runId: string | undefined, stop: Stop): () => void;
  /** Ends the run of this name, and answers whether there was one. */
  cancel(runId: string): boolean;
}

export function createRuns(): Runs {
  const running = new Map<string, Stop>();
  return {
    start(runId, stop) {
      if (runId === undefined) return () => undefined;
      if (running.has(runId)) throw notSent("A run of this name is already running on this connection.");
      running.set(runId, stop);
      return () => {
        if (running.get(runId) === stop) running.delete(runId);
      };
    },
    cancel(runId) {
      const stop = running.get(runId);
      stop?.stop("cancelled");
      return stop !== undefined;
    },
  };
}
