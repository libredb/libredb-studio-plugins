/**
 * The runs of one session, by the name Studio gives each. A stop ends the request that is out at once: nothing was
 * changed, and Google counts the read all the same. Studio may end a run by its call's signal and send the cancel
 * behind it, so the last runs that were stopped are known by name for a while.
 */
import { refusedBeforeSend, SheetsError } from "./errors";
import { CLOSED } from "./refresh";

const MAX_STOPPED = 64;
const SAME_NAME = "A run of this name is already running on this connection.";

export interface Run {
  /** Fires when the run is stopped by its name or with the session. */
  readonly signal: AbortSignal;
  /** Lets go of the run's name. */
  end(): void;
}

export class Runs {
  private readonly named = new Map<string, AbortController>();
  private readonly open = new Set<AbortController>();
  private readonly stopped = new Set<string>();
  private closed = false;

  /** `caller` is the signal of the call the run is for. */
  start(runId: string | undefined, caller: AbortSignal): Run {
    if (this.closed) throw new SheetsError("connection", CLOSED);
    if (runId !== undefined && this.named.has(runId)) throw refusedBeforeSend(SAME_NAME);
    const stop = new AbortController();
    this.open.add(stop);
    if (runId !== undefined) {
      this.named.set(runId, stop);
      this.stopped.delete(runId);
    }
    return {
      signal: stop.signal,
      end: () => {
        this.open.delete(stop);
        if (runId === undefined || this.named.get(runId) !== stop) return;
        this.named.delete(runId);
        if (stop.signal.aborted || caller.aborted) this.remember(runId);
      },
    };
  }

  /** Whether the run of this name was there to be stopped, or was stopped before. */
  cancel(runId: string): boolean {
    const run = this.named.get(runId);
    run?.abort();
    return run !== undefined || this.stopped.has(runId);
  }

  /** Stops every run and admits no other. */
  close(): void {
    this.closed = true;
    for (const run of this.open) run.abort();
  }

  private remember(runId: string): void {
    this.stopped.add(runId);
    if (this.stopped.size > MAX_STOPPED) this.stopped.delete(this.stopped.values().next().value as string);
  }
}
