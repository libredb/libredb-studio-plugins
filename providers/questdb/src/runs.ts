/**
 * The runs of one session by the name Studio gave each, so a cancel ends the run it names and no other. A run lasts
 * until its result is closed. A run without a name goes on all the same and cannot be cancelled by one.
 */
import { refusedBeforeSend } from "./errors";
import type { Stop } from "./stop";

/** The time a cancel keeps for its own answer. */
const KEPT_MS = 500;

export interface Runs {
  /** Keeps `stop` under the run's name, and answers what lets go of it. */
  start(runId: string | undefined, stop: Stop): () => void;
  /**
   * Ends the run of this name, and answers whether that was its end: false where there is none, and where it is not
   * known shortly before `deadline`. The run is still ended then.
   */
  cancel(runId: string, deadline: number): Promise<boolean>;
}

export function createRuns(): Runs {
  const running = new Map<string, Stop>();
  return {
    start(runId, stop) {
      if (runId === undefined) return () => undefined;
      if (running.has(runId)) {
        throw refusedBeforeSend("A run of this name is already running on this connection. Nothing was sent.");
      }
      running.set(runId, stop);
      return () => {
        if (running.get(runId) === stop) running.delete(runId);
      };
    },
    async cancel(runId, deadline) {
      const stop = running.get(runId);
      if (stop === undefined) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<boolean>((answer) => {
        timer = setTimeout(() => answer(false), Math.max(0, Math.min(deadline - Date.now() - KEPT_MS, 2 ** 31 - 1)));
      });
      const stopped = await Promise.race([stop.stop("cancelled"), late]);
      clearTimeout(timer);
      return stopped;
    },
  };
}
