/**
 * How a request that is out ends when its call is stopped.
 *
 * Closing the socket stops nothing on the server: a statement goes on and is committed. The broker ends one by a signal
 * to the process that runs it, asked for on a second socket. The process takes one signal for each request and hears no
 * second one, and it loses one that arrives before it took the request up. So one signal is sent, no sooner than
 * `SIGNAL_AFTER_MS` after the request, and the connection is held until the request is answered: nothing else is sent on
 * it that the signal could reach instead.
 */
import { CubridError, STILL_RUNNING, stopped } from "./errors";
import { forAtMost, unlessStopped } from "./pause";

/** How long after a request its process has surely taken it up. */
const SIGNAL_AFTER_MS = 100;
/** How long the server's own time for a statement goes first, where that is why the call is stopped. */
const OWN_TIME_MS = 500;
/** How long a stopped request has to end. */
export const STOP_MS = 10_000;

/** The process of a connection, as a stop needs it. */
export interface Stoppable {
  /** Asks for the signal, and answers whether the process may have got it. It never fails. */
  signal(): Promise<boolean>;
  /** One request that does nothing, which a signal that came too late would reach instead of a statement. */
  round(): Promise<void>;
  close(error: CubridError): void;
}

/**
 * The answer to what `send` sends. Once `stop` is over, the request is given its one signal where `signals`, and its
 * answer is waited for no longer than `STOP_MS`: then the connection is closed, since nobody can say what stands on it.
 */
export async function untilStopped<T>(
  process: Stoppable,
  send: () => Promise<T>,
  { stop, signals, interrupted }: StopRules<T>,
): Promise<T> {
  const sent = performance.now();
  const answer = send();
  let over = false;
  const done = answer.then(
    () => {},
    () => {},
  );
  const ended = done.then(() => {
    over = true;
  });
  await unlessStopped(ended, stop).catch(() => {});
  if (over) return answer;
  const timedOut = stopped(stop).kind === "timeout";
  if (signals) await forAtMost(Math.max(sent + SIGNAL_AFTER_MS - performance.now(), timedOut ? OWN_TIME_MS : 0), ended);
  const signalled = signals && !over ? process.signal() : Promise.resolve(false);
  await forAtMost(STOP_MS, ended);
  if (!over) process.close(new CubridError(timedOut ? "timeout" : "cancelled", STILL_RUNNING));
  const reached = await signalled;
  if (over && reached && !interrupted(await answer)) await process.round();
  return answer;
}

export interface StopRules<T> {
  readonly stop: AbortSignal;
  /** Whether the request is one the process can be signalled for. */
  readonly signals: boolean;
  /** Whether `answer` says that the signal ended the request. */
  readonly interrupted: (answer: T) => boolean;
}
