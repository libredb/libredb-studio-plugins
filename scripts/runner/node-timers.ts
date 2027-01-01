/**
 * Loaded into every test file ahead of it: a time that Node.js refuses fails here too.
 *
 * The tests run under Bun, and Studio runs the packages under Node.js. `AbortSignal.timeout` takes whole milliseconds
 * alone there, and any number in Bun, so what is left of a time by `performance.now()` passes every test and fails in
 * Studio.
 */
const ownTimeout = AbortSignal.timeout.bind(AbortSignal);
const MOST = 2 ** 32 - 1;

AbortSignal.timeout = (delay: number): AbortSignal => {
  if (!Number.isInteger(delay) || delay < 0 || delay > MOST) {
    const message = `Node.js takes a whole number of milliseconds from 0 to ${MOST} here, and this is ${String(delay)}.`;
    throw Object.assign(new RangeError(message), { code: "ERR_OUT_OF_RANGE" });
  }
  return ownTimeout(delay);
};
