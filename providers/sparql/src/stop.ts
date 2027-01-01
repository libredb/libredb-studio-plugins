/**
 * What ends the requests of one call: a cancel, the call itself and its time. Its timer and its listener go with
 * `over`, so nothing of a call is left behind it.
 */
import type { CallContext } from "@libredb/provider-sdk/calls";

export type StopReason = "cancelled" | "timeout";

export interface Stop {
  /** Fires with the stop, and carries a timeout as the transport reads one. */
  readonly signal: AbortSignal;
  /** The time of the call, which a failure names. */
  readonly callMs: number;
  /** Why it was stopped, undefined while it goes on. */
  readonly reason: StopReason | undefined;
  stop(reason: StopReason): void;
  /** Lets go of the timer and the call. */
  over(): void;
}

const MAX_TIMER_MS = 2 ** 31 - 1;

/** The stop of a call that takes at most `mostMs`, and no longer than it has. */
export function createStop(ctx: Pick<CallContext, "deadline" | "signal">, mostMs = MAX_TIMER_MS): Stop {
  const controller = new AbortController();
  const callMs = Math.max(0, Math.min(ctx.deadline - Date.now(), mostMs, MAX_TIMER_MS));
  let reason: StopReason | undefined;
  const stop = (why: StopReason): void => {
    if (reason !== undefined) return;
    reason = why;
    controller.abort(new DOMException(why, why === "timeout" ? "TimeoutError" : "AbortError"));
  };
  // The call's own signal fires at its deadline too.
  const onCall = (): void => stop(Date.now() >= ctx.deadline ? "timeout" : "cancelled");
  const timer = setTimeout(() => stop("timeout"), callMs);
  ctx.signal.addEventListener("abort", onCall, { once: true });
  if (ctx.signal.aborted) onCall();
  // Nothing is sent for a call that has no time left.
  else if (callMs === 0) stop("timeout");
  return {
    signal: controller.signal,
    callMs,
    get reason() {
      return reason;
    },
    stop,
    over() {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onCall);
    },
  };
}
