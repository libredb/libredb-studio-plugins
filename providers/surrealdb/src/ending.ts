/**
 * The end of a call that the package ends itself: at its time, because Studio asked for it, or because the session
 * closes. All of them end the call through one signal, and the first one says why.
 *
 * The time is kept here and not by the call's gRPC deadline alone, because the SDK's channel says of a call its signal
 * ended whether it was ever sent, and of one its deadline ended it does not.
 */
import type { EndReason } from "./refusals";

/** The longest a timer of the runtime waits. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How long after the call's own end the channel ends it, had the signal not. */
const GRACE_MS = 5_000;

export interface Ending {
  readonly signal: AbortSignal;
  /** The gRPC deadline that stands behind the signal. */
  readonly deadline: Date;
  readonly why: EndReason | undefined;
  /** Ends the call; answers false where it had ended before. */
  end(why: EndReason): boolean;
  /** Lets go of the timer and of the caller's signal, once the call is over. */
  over(): void;
}

/** An end at `timeoutMs`, or as soon as the caller's signal aborts, which past its deadline is the time's too. */
export function createEnding(
  call: { readonly signal: AbortSignal; readonly deadline: number },
  timeoutMs: number,
): Ending {
  const controller = new AbortController();
  let why: EndReason | undefined;
  let done = false;
  const wait = Math.min(Math.max(timeoutMs, 0), MAX_TIMER_MS);
  const end = (reason: EndReason): boolean => {
    if (done || why !== undefined) return false;
    why = reason;
    controller.abort();
    return true;
  };
  const timer = setTimeout(() => void end("timeout"), wait);
  const aborted = (): void => void end(Date.now() >= call.deadline ? "timeout" : "cancelled");
  call.signal.addEventListener("abort", aborted, { once: true });
  if (call.signal.aborted) aborted();
  return {
    signal: controller.signal,
    deadline: new Date(Date.now() + wait + GRACE_MS),
    get why() {
      return why;
    },
    end,
    over() {
      done = true;
      clearTimeout(timer);
      call.signal.removeEventListener("abort", aborted);
    },
  };
}
