/** How the work of a text grows with its length, by the processor's time, which a busy machine does not lengthen. */

const ROUNDS = 5;
/** Below this many microseconds a text is read in no time, and its growth is the noise of the measurement. */
const NOTHING = 5_000;

function spent(work: () => void): number {
  const before = process.cpuUsage();
  work();
  const { user, system } = process.cpuUsage(before);
  return user + system;
}

/**
 * How many times as long `work` takes for a size of 4n as for one of n: about 4 where it reads a text once, and 16
 * where it reads it again for each of its parts. Each size is measured in turn and its least time is taken.
 */
export function growthOf(work: (size: number) => void, size: number): number {
  // The first run of a text also pays for the compiler.
  work(4 * size);
  let [short, long] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  for (let round = 0; round < ROUNDS; round += 1) {
    short = Math.min(
      short,
      spent(() => work(size)),
    );
    long = Math.min(
      long,
      spent(() => work(4 * size)),
    );
  }
  return long / Math.max(short, NOTHING);
}

/** What a growth has to stay below: far from the 4 of a text that is read once, and from the 16 of a quadratic one. */
export const QUADRATIC = 11;
