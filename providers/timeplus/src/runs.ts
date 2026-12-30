/**
 * The runs of one session by the name Studio gave each, so a cancel ends the run it names and no other. A run lasts
 * until its result is closed. A run without a name goes on all the same and cannot be cancelled by one.
 */
import { refusedBeforeSend } from "./errors";
import type { Stop } from "./stop";

/** The time a cancel keeps for its own answer. */
const KEPT_MS = 500;

/** The longest a close waits for the server's word on the statements it ends. */
const CLOSE_MS = 2_000;

/** What `asked` answers, or false where that takes longer than `ms`. */
async function within<Value>(asked: Promise<Value>, ms: number): Promise<Value | false> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((answer) => {
    timer = setTimeout(() => answer(false), Math.max(0, Math.min(ms, 2 ** 31 - 1)));
  });
  const answered = await Promise.race([asked, late]);
  clearTimeout(timer);
  return answered;
}

export interface Runs {
  /** Keeps `stop` under the run's name, and answers what lets go of it. */
  start(runId: string | undefined, stop: Stop): () => void;
  /**
   * Ends the run of this name, and answers whether that was its end: false where there is none, and where it is not
   * known shortly before `deadline`. The run is still ended then.
   */
  cancel(runId: string, deadline: number): Promise<boolean>;
  /** Ends every run, and waits a moment for what the server says of them. */
  endAll(): Promise<void>;
}

export function createRuns(): Runs {
  const running = new Map<string, Stop>();
  const all = new Set<Stop>();
  return {
    start(runId, stop) {
      if (runId !== undefined && running.has(runId)) {
        throw refusedBeforeSend("A run of this name is already running on this connection. Nothing was sent.");
      }
      if (runId !== undefined) running.set(runId, stop);
      all.add(stop);
      return () => {
        all.delete(stop);
        if (runId !== undefined && running.get(runId) === stop) running.delete(runId);
      };
    },
    async cancel(runId, deadline) {
      const stop = running.get(runId);
      return stop !== undefined && (await within(stop.stop("cancelled"), deadline - Date.now() - KEPT_MS));
    },
    async endAll() {
      await within(Promise.all([...all].map((stop) => stop.stop("cancelled"))), CLOSE_MS);
    },
  };
}
