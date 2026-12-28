/**
 * The runs of one session by the name Studio gave each, so a cancel ends the run it names and no other. A run lasts
 * until its result is closed, since a later page may still be asked for then. A run without a name goes on all the same
 * and cannot be cancelled by one.
 */
import { refusedBeforeSend } from "./errors";

/** A search that is out and can be cancelled on the server, by the id it was sent with. */
export interface Search {
  readonly collection: string;
  readonly uuid: string;
}

export interface Run {
  /** Fires with a cancel of this run, and with `stop`. */
  readonly signal: AbortSignal;
  /** Notes the search of the run that is out, undefined after its answer. */
  searches(search: Search | undefined): void;
  /** Ends the requests of the run that are out. */
  stop(): void;
  /** Lets go of the run's name. */
  end(): void;
}

export interface Runs {
  start(runId: string | undefined): Run;
  /** Ends the run of this name and answers the search it had out; undefined where no such run was there. */
  cancel(runId: string): { readonly search: Search | undefined } | undefined;
}

export function createRuns(): Runs {
  const running = new Map<string, { readonly controller: AbortController; search: Search | undefined }>();
  return {
    start(runId) {
      const run = { controller: new AbortController(), search: undefined as Search | undefined };
      if (runId !== undefined) {
        if (running.has(runId)) {
          throw refusedBeforeSend("A run of this name is already running on this connection. Nothing was sent.");
        }
        running.set(runId, run);
      }
      return {
        signal: run.controller.signal,
        searches(search) {
          run.search = search;
        },
        stop: () => run.controller.abort(),
        end() {
          if (runId !== undefined && running.get(runId) === run) running.delete(runId);
        },
      };
    },
    cancel(runId) {
      const run = running.get(runId);
      if (run === undefined) return undefined;
      const { search } = run;
      run.controller.abort();
      return { search };
    },
  };
}
