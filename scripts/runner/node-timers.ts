/**
 * Loaded into every test file ahead of it: a time that Node.js refuses, or does not wait for, fails here too.
 *
 * The tests run under Bun, and Studio runs the packages under Node.js. `AbortSignal.timeout` takes whole milliseconds
 * alone there, and any number in Bun, so what is left of a time by `performance.now()` passes every test and fails in
 * Studio. A time past 2 ** 31 - 1 is taken there and ends after one millisecond, and Bun waits for it.
 */
const ownTimeout = AbortSignal.timeout.bind(AbortSignal);
const MOST = 2 ** 31 - 1;

AbortSignal.timeout = (delay: number): AbortSignal => {
  if (!Number.isInteger(delay) || delay < 0 || delay > MOST) {
    const message = `Node.js waits for a whole number of milliseconds from 0 to ${MOST} here, and this is ${String(delay)}.`;
    throw Object.assign(new RangeError(message), { code: "ERR_OUT_OF_RANGE" });
  }
  return ownTimeout(delay);
};
