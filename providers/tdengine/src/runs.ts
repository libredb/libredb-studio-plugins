/**
 * The runs of one session by the name Studio gave each, so a cancel stops the run it names and no other. A run lasts
 * until its result is closed, since its rows may still be coming then. A run without a name goes on all the same and
 * cannot be cancelled by one.
 */
import { refusedBeforeSend } from "./errors";

export interface Runs {
  /** Names a run that `stop` stops; the answer lets go of the name. */
  start(runId: string | undefined, stop: () => Promise<boolean>): () => void;
  /** Stops the run of this name, and answers whether it is stopped; false where there is none. */
  cancel(runId: string): Promise<boolean>;
}

export function createRuns(): Runs {
  const running = new Map<string, () => Promise<boolean>>();
  return {
    start(runId, stop) {
      if (runId === undefined) return () => {};
      if (running.has(runId)) {
        throw refusedBeforeSend("A run of this name is already running on this connection. Nothing was sent.");
      }
      running.set(runId, stop);
      return () => {
        if (running.get(runId) === stop) running.delete(runId);
      };
    },
    cancel: (runId) => running.get(runId)?.() ?? Promise.resolve(false),
  };
}
