/**
 * What one console run takes, and how it sends: the parts the reads (`execute.ts`) and the writes (`writes.ts`) share.
 */
import type { S3CallOptions, S3Operation, S3Surface } from "../client";

export interface S3RunContext {
  /** The run's signal (cancel and session end) and its one deadline, the connection's query timeout. */
  readonly call: S3CallOptions;
  /** The connection's Bucket field: bucket listings answer it with no request. */
  readonly pinnedBucket?: string;
  /**
   * The clock the deadline is written on, in epoch milliseconds: `find --newer-than` counts an age back from it, and
   * `presign` dates a link by it.
   */
  readonly now: () => number;
}

/**
 * Ends a run that was cancelled before it sends. One whose time is up goes on to the wait for a permit, which ends at
 * once and notes the request's names, since the sentence of a deadline says what was asked (`withPermit`).
 */
export function stopIfCancelled({ signal }: S3CallOptions): void {
  if (signal.reason instanceof DOMException && signal.reason.name === "TimeoutError") return;
  signal.throwIfAborted();
}

/** One client operation: nothing is sent once the run is stopped, and any failure is the surface's. */
export async function send<T>(
  surface: S3Surface,
  operation: S3Operation,
  call: S3CallOptions,
  request: () => Promise<T>,
): Promise<T> {
  try {
    stopIfCancelled(call);
    return await request();
  } catch (error) {
    throw surface.fail(error, operation);
  }
}
