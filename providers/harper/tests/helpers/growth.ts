/** How the work over a text grows with its length, by the processor's time, which a busy machine does not lengthen. */

const ROUNDS = 5;
/** A sample takes at least this many microseconds, and this many steps of its clock. */
const LEAST = 5_000;
const STEPS = 4;

/** The processor's time this process has taken, in microseconds. */
const processorTime = (): number => {
  const { user, system } = process.cpuUsage();
  return user + system;
};

/** The step `clock` moves in: 15.6 ms on Windows, and about a microsecond elsewhere. */
function stepOf(clock: () => number): number {
  const after = (time: number): number => {
    for (;;) {
      const now = clock();
      if (now !== time) return now;
    }
  };
  const first = after(clock());
  return after(first) - first;
}

/**
 * How many times as long `work` takes for a size of 4n as for one of n: about 4 where it reads a text once, and 16
 * where it reads it again for each of its parts. Both are done as often as the shorter one needs for a sample the clock
 * can tell, each in turn, and the least time of each is taken.
 */
export function growthOf(work: (size: number) => void, size: number, clock = processorTime): number {
  const enough = Math.max(LEAST, STEPS * stepOf(clock));
  let times = 1;
  const spent = (length: number): number => {
    const before = clock();
    for (let time = 0; time < times; time += 1) work(length);
    return clock() - before;
  };
  // The first run of a text also pays for the compiler.
  work(4 * size);
  while (spent(size) < enough) times *= 2;
  let [short, long] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  for (let round = 0; round < ROUNDS; round += 1) {
    short = Math.min(short, spent(size));
    long = Math.min(long, spent(4 * size));
  }
  // Work that became faster behind the count of its times can take less than a sample should.
  return long / Math.max(short, enough / 2);
}

/** What a growth stays below: far from the 4 of a text that is read once, and from the 16 of a quadratic one. */
export const QUADRATIC = 11;
