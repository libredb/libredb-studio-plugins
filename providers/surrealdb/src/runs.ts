/**
 * The runs of one session by the name Studio gave each, so a cancel ends the run it names and no other. A run lasts
 * until its result is closed. A run without a name goes on all the same and cannot be cancelled by one.
 */
import type { Ending } from "./ending";
import { refusedBeforeSend } from "./errors";

export interface Runs {
  /** Keeps `ending` under the run's name, and answers what lets go of it. */
  start(runId: string | undefined, ending: Ending): () => void;
  /** Ends the run of this name, and answers false where there is none or it had ended. */
  cancel(runId: string): boolean;
}

export function createRuns(): Runs {
  const running = new Map<string, Ending>();
  return {
    start(runId, ending) {
      if (runId === undefined) return () => undefined;
      if (running.has(runId)) {
        throw refusedBeforeSend("A run of this name is already running on this connection. Nothing was sent.");
      }
      running.set(runId, ending);
      return () => {
        if (running.get(runId) === ending) running.delete(runId);
      };
    },
    cancel: (runId) => running.get(runId)?.end("cancelled") ?? false,
  };
}
