/**
 * The runs of one session by the name Studio gave each, so a cancel ends the run it names and no other. A run lasts
 * until everything it asks for is read; the rows are in memory then. A run without a name goes on all the same
 * and cannot be cancelled by one.
 */
import { refusedBeforeSend } from "./errors";

export interface Run {
  /** Fires with a cancel of this run. */
  readonly signal: AbortSignal;
  /** Lets go of the run's name. */
  end(): void;
}

export interface Runs {
  start(runId: string | undefined): Run;
  /** Ends the run of this name, and answers whether there was one. */
  cancel(runId: string): boolean;
}

export function createRuns(): Runs {
  const running = new Map<string, AbortController>();
  return {
    start(runId) {
      const controller = new AbortController();
      if (runId !== undefined) {
        if (running.has(runId)) {
          throw refusedBeforeSend("A run of this name is already running on this connection.");
        }
        running.set(runId, controller);
      }
      return {
        signal: controller.signal,
        end() {
          if (runId !== undefined && running.get(runId) === controller) running.delete(runId);
        },
      };
    },
    cancel(runId) {
      const controller = running.get(runId);
      controller?.abort();
      return controller !== undefined;
    },
  };
}
