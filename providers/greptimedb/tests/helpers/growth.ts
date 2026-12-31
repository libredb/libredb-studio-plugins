/** How the work over a text grows with its length, by the processor's time, which a busy machine does not lengthen. */

const ROUNDS = 5;
/** Below this many microseconds the growth is the noise of the measurement. */
const NOISE = 5_000;

function spent(work: () => void): number {
  const before = process.cpuUsage();
  work();
  const { user, system } = process.cpuUsage(before);
  return user + system;
}

/** How many times as long `work` takes for 4n as for n: about 4 where a text is read once, and 16 where it is not. */
export function growthOf(work: (size: number) => void, size: number): number {
  // The first run also pays for the compiler.
  work(4 * size);
  const least = (length: number): number =>
    Math.min(...Array.from({ length: ROUNDS }, () => spent(() => work(length))));
  const short = least(size);
  return least(4 * size) / Math.max(short, NOISE);
}

/** What a growth stays below: far from the 4 of a text that is read once, and from the 16 of a quadratic one. */
export const QUADRATIC = 11;
