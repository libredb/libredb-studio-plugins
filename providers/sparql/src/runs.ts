/**
 * The runs of one session by the name Studio gave each, so a cancel ends the run it names and no other. A run lasts
 * until its result is closed. A run without a name goes on all the same and cannot be cancelled by one.
 *
 * A cancel closes the run's connection. That ends a server that is sending rows, and a query that was not sent yet. A
 * server that still looks for the first row does not see it and works on, so a cancel answers then that it did not end
 * the query.
 */
import { refusedBeforeSend } from "./errors";
import type { Stop } from "./stop";

export interface Run {
  /** Its first row came. */
  rowsBegan(): void;
  readonly hasRows: boolean;
  /** Lets go of the run's name. `isStopped` says that the server does no work for it any more. */
  end(isStopped: boolean): void;
}

export interface Runs {
  start(runId: string | undefined, stop: Stop): Run;
  /** Ends the run of this name, and answers whether that ended the query: false where there is no run. */
  cancel(runId: string): Promise<boolean>;
}

interface Running {
  readonly stop: Stop;
  readonly run: Run;
  readonly ended: Promise<boolean>;
}

export function createRuns(): Runs {
  const running = new Map<string, Running>();
  return {
    start(runId, stop) {
      if (runId !== undefined && running.has(runId)) {
        throw refusedBeforeSend("A run of this name is already running on this connection.");
      }
      let hasRows = false;
      let settle: (isStopped: boolean) => void = () => undefined;
      const ended = new Promise<boolean>((resolve) => {
        settle = resolve;
      });
      const run: Run = {
        rowsBegan() {
          hasRows = true;
        },
        get hasRows() {
          return hasRows;
        },
        end(isStopped) {
          if (runId !== undefined && running.get(runId)?.run === run) running.delete(runId);
          settle(isStopped);
        },
      };
      if (runId !== undefined) running.set(runId, { stop, run, ended });
      return run;
    },
    async cancel(runId) {
      const found = running.get(runId);
      if (found === undefined) return false;
      found.stop.stop("cancelled");
      // The run hears of the stop at once, and says then whether the query had been sent.
      return found.run.hasRows || found.ended;
    },
  };
}
