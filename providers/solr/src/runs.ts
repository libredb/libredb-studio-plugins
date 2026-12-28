/**
 * The runs of one session by the name Studio gave each, so a cancel ends the run it names and no other. A run lasts
 * until its result is closed, since a later page may still be asked for then. A run without a name goes on all the same
 * and cannot be cancelled by one.
 *
 * A cancel ends the request here alone. The server goes on until the time limit every search is sent with, since
 * the package does not send the parameters by which a SolrCloud ends a search earlier. The live check of a collapse
 * holds that.
 */
import { refusedBeforeSend } from "./errors";

export interface Run {
  /** Fires with a cancel of this run, and with `stop`. */
  readonly signal: AbortSignal;
  /** Ends the requests of the run that are out. */
  stop(): void;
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
          throw refusedBeforeSend("A run of this name is already running on this connection. Nothing was sent.");
        }
        running.set(runId, controller);
      }
      return {
        signal: controller.signal,
        stop: () => controller.abort(),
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
