/**
 * The running reads of one session by the name Studio gave each, so a cancel ends the read it names and no other. A
 * read without a name runs all the same and cannot be cancelled by one.
 */
import { refusedBeforeSend } from "./errors";

export interface Runs {
  /** Runs `work` under `runId` with a signal that a cancel aborts. */
  track<T>(runId: string | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /** Whether a run of this name was there to cancel. */
  cancel(runId: string): boolean;
}

export function createRuns(): Runs {
  const running = new Map<string, AbortController>();
  return {
    async track(runId, work) {
      const controller = new AbortController();
      if (runId === undefined) return work(controller.signal);
      if (running.has(runId)) throw refusedBeforeSend("A read of this name is already running on this connection.");
      running.set(runId, controller);
      try {
        return await work(controller.signal);
      } finally {
        running.delete(runId);
      }
    },
    cancel(runId) {
      const controller = running.get(runId);
      controller?.abort();
      return controller !== undefined;
    },
  };
}
