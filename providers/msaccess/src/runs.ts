/**
 * The runs of one session by the name Studio gave each, so a cancel ends the run it names and no other. A run lasts
 * until its reader is gone. A run without a name goes on all the same and cannot be cancelled by one.
 */
import { refusedBeforeSend } from "./errors";

export interface Run {
  /** Fires with a cancel of this run. */
  readonly signal: AbortSignal;
  /** Tells that the run's reader is gone, or never was. */
  end(): void;
}

export interface Runs {
  start(runId: string | undefined): Run;
  /** Ends the run of this name and waits until it has ended. Answers whether there was one. */
  cancel(runId: string): Promise<boolean>;
}

interface Running {
  readonly controller: AbortController;
  readonly ended: Promise<void>;
}

export function createRuns(): Runs {
  const running = new Map<string, Running>();
  return {
    start(runId) {
      const controller = new AbortController();
      if (runId === undefined) return { signal: controller.signal, end: () => {} };
      if (running.has(runId)) throw refusedBeforeSend("A run of this name is already running on this connection.");
      const { promise: ended, resolve } = Promise.withResolvers<void>();
      running.set(runId, { controller, ended });
      return {
        signal: controller.signal,
        end() {
          running.delete(runId);
          resolve();
        },
      };
    },
    async cancel(runId) {
      const run = running.get(runId);
      run?.controller.abort();
      await run?.ended;
      return run !== undefined;
    },
  };
}
