/**
 * How the DuckDB databases open in one process share its memory (src/memory.ts), over databases that only count: what
 * each was told its limit is, what it holds, and what it refuses. tests/integration/shared-memory.test.ts holds the same
 * rules on real databases.
 */
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { availableParallelism, totalmem } from "node:os";
import { type DatabaseMemory, SharedMemory } from "../../src/memory";

const MIB = 2 ** 20;

/** A database that holds `holds` MiB of tables in memory, of which it cannot give back `stuck`. */
class Counted implements DatabaseMemory {
  /** The limits it took, in MiB, in their order. */
  readonly limits: number[] = [];
  asked = 0;
  constructor(
    public holds = 0,
    public stuck = 0,
  ) {}
  async kept(): Promise<number> {
    this.asked += 1;
    return this.holds * MIB;
  }
  async limit(bytes: number): Promise<void> {
    const to = bytes / MIB;
    // What can be written out is, whether the limit is then refused or not.
    this.holds = Math.max(this.stuck, Math.min(this.holds, to));
    if (this.stuck > to) throw new Error("Out of Memory Error: Failed to change memory limit");
    this.limits.push(to);
  }
}

/** The memory of a container of 576 MiB, of which the databases share 128, and keep their part for `idleMs`. */
const container = (idleMs?: number) => new SharedMemory(576 * MIB, idleMs);

/** Longer than a test runs. */
const A_WHILE_MS = 60_000;

/** An open database for each of `counted`, which share `memory`, and keep nothing once a work is over. */
function shared(counted: readonly Counted[], memory = container(0)) {
  const parts = counted.map((database) => memory.part(database));
  for (const part of parts) part.opened();
  return { memory, parts };
}

/** Settles once every database whose work ended has given way, and the budget is divided for it. */
async function idle(memory: SharedMemory): Promise<void> {
  await Bun.sleep(5);
  await memory.settled();
}

const rounded = (values: readonly number[]) => values.map(Math.round);

describe("what the databases may take together", () => {
  test.each([
    [256, 32],
    [512, 96],
    [1024, 352],
    [2048, 864],
    [16_384, 8032],
  ])("of %i MiB they share %i MiB", (total, budget) => {
    expect(new SharedMemory(total * MIB).budget).toBe(budget * MIB);
  });

  test.each([
    [64, 1],
    [256, 1],
    [512, 3],
    [1024, 11],
    [1_048_576, 1_000_000],
  ])("of %i MiB each has work for %i threads, on as many processors at the most", (total, threads) => {
    expect(new SharedMemory(total * MIB).threads).toBe(Math.min(threads, availableParallelism()));
  });

  test.each([
    ["the container's limit", 512 * MIB, 512 * MIB],
    ["the machine's where nothing limits the process", 2 ** 64, totalmem()],
    ["the machine's where no limit is known", 0, totalmem()],
  ])("the server's memory is %s", (_what, limit, total) => {
    const constrained = spyOn(process, "constrainedMemory").mockReturnValue(limit);
    try {
      expect(new SharedMemory().budget).toBe(new SharedMemory(total).budget);
    } finally {
      constrained.mockRestore();
    }
  });
});

describe("the parts of the databases at work", () => {
  test("one that is alone has the whole, and is told so once for the statements it is given one after the other", async () => {
    const only = new Counted();
    const { memory, parts } = shared([only], container(A_WHILE_MS));

    for (let run = 0; run < 3; run += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
      (await parts[0].work())();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await idle(memory);
    }

    expect(only.limits).toEqual([128]);
    expect(only.asked).toBe(0);
  });

  test("an idle one gives way to the one at work, and has the whole again once it works", async () => {
    const [first, second] = [new Counted(), new Counted()];
    const { memory, parts } = shared([first, second]);
    (await parts[0].work())();
    await idle(memory);
    expect([first.limits, second.limits]).toEqual([[128, 1], [1]]);

    (await parts[1].work())();
    await idle(memory);
    expect([first.limits, second.limits]).toEqual([
      [128, 1],
      [1, 128, 1],
    ]);

    await parts[0].work();
    expect([first.limits, second.limits]).toEqual([
      [128, 1, 128],
      [1, 128, 1],
    ]);
  });

  test("one that gave way is not asked again while it stays idle", async () => {
    const [first, second, third] = [new Counted(), new Counted(), new Counted()];
    const { memory, parts } = shared([first, second]);
    for (let run = 0; run < 3; run += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
      (await parts[1].work())();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await idle(memory);
    }
    // An equal part is smaller from here on, and it holds less than that already.
    memory.part(third).opened();
    await parts[1].work();

    expect(first.asked).toBe(1);
    expect(first.limits).toEqual([1]);
  });

  test("two at work have half each, and once one is idle the other has the whole", async () => {
    const [first, second] = [new Counted(), new Counted()];
    const { memory, parts } = shared([first, second]);

    const over = await parts[0].work();
    await parts[1].work();
    expect([first.limits.at(-1), second.limits.at(-1)]).toEqual([64, 64]);

    over();
    await idle(memory);
    expect([first.limits.at(-1), second.limits.at(-1)]).toEqual([1, 128]);
  });

  test("no limit is raised before the others have come down, so that together they never pass the budget", async () => {
    const databases = [new Counted(), new Counted()];
    const told: [number, number][] = [];
    for (const [index, database] of databases.entries()) {
      const limit = database.limit.bind(database);
      database.limit = async (bytes) => {
        await limit(bytes);
        told.push([index, bytes / MIB]);
      };
    }
    const { parts } = shared(databases);
    await parts[0].work();
    await parts[1].work();

    expect(told).toEqual([
      [1, 1],
      [0, 128],
      [0, 64],
      [1, 64],
    ]);
  });

  test("one that was used a moment ago gives way at once where another begins to work, and has the whole when it works again", async () => {
    const [first, second] = [new Counted(), new Counted()];
    const { parts } = shared([first, second], container(A_WHILE_MS));
    (await parts[0].work())();

    (await parts[1].work())();
    expect([first.limits, second.limits]).toEqual([
      [128, 1],
      [1, 128],
    ]);

    await parts[0].work();
    expect([first.limits.at(-1), second.limits.at(-1)]).toEqual([128, 1]);
  });

  test("a second work on one that is at work takes nothing from one that was used a moment ago", async () => {
    const [first, second] = [new Counted(), new Counted()];
    const { parts } = shared([first, second], container(A_WHILE_MS));
    await parts[0].work();
    for (let run = 0; run < 3; run += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
      (await parts[1].work())();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      (await parts[0].work())();
    }

    expect([first.limits, second.limits]).toEqual([
      [128, 64],
      [1, 64],
    ]);
  });

  test("a second work on a database waits until the first one has its part", async () => {
    const [first, second] = [new Counted(), new Counted()];
    const { memory, parts } = shared([first, second]);
    (await parts[0].work())();
    (await parts[1].work())();
    await idle(memory);
    expect(first.limits).toEqual([128, 1]);

    void parts[0].work();
    await parts[0].work();

    expect(first.limits).toEqual([128, 1, 128]);
  });

  test("a database at work twice is one part, until both of its works are over", async () => {
    const [first, second] = [new Counted(), new Counted()];
    const { memory, parts } = shared([first, second]);
    const [one, two] = [await parts[0].work(), await parts[0].work()];
    await parts[1].work();
    expect(first.limits.at(-1)).toBe(64);

    one();
    // Said twice, it counts once.
    one();
    await idle(memory);
    expect([first.limits.at(-1), second.limits.at(-1)]).toEqual([64, 64]);

    two();
    await idle(memory);
    expect(second.limits.at(-1)).toBe(128);
  });

  test("an idle one keeps its in-memory tables up to an equal part, and what it keeps is not given twice", async () => {
    const [small, large, third] = [new Counted(20), new Counted(100), new Counted()];
    const { parts } = shared([small, large, third]);

    await parts[2].work();

    // Each beside the 1 MiB that an idle one has for itself.
    const equal = 128 / 3;
    expect(small.limits).toEqual([21]);
    expect(rounded(large.limits)).toEqual([Math.round(equal + 1)]);
    expect(rounded(third.limits)).toEqual([Math.round(128 - 20 - equal)]);
  });

  test("one that cannot give back enough keeps its limit, counts with what it holds, and fails nobody's statement", async () => {
    const [stuck, other, second] = [new Counted(90, 50), new Counted(), new Counted()];
    const { memory, parts } = shared([stuck, other, second]);

    (await parts[2].work())();
    await idle(memory);
    await parts[2].work();

    expect(stuck.limits).toEqual([]);
    expect(second.limits).toEqual([128 - 50, 1, 128 - 50]);
    // Read once before the limit and once after its refusal, and not again.
    expect(stuck.asked).toBe(2);
  });

  test("where the idle ones hold more than their parts, the one at work still has an equal one", async () => {
    const [stuck, second] = [new Counted(120, 120), new Counted()];
    const { parts } = shared([stuck, second]);

    await parts[1].work();

    expect(second.limits).toEqual([64]);
  });

  test("one at work that cannot come down to its part keeps its limit, and is asked again at the next change", async () => {
    const [first, second, third] = [new Counted(), new Counted(), new Counted()];
    const { parts } = shared([first, second, third]);
    await parts[0].work();
    first.stuck = 100;

    await parts[1].work();
    expect([first.limits, second.limits]).toEqual([[128], [1, 64]]);

    first.stuck = 0;
    await parts[2].work();
    expect(rounded(first.limits)).toEqual([128, 43]);
  });

  test("one that does not answer what it keeps is counted with nothing", async () => {
    const [silent, second] = [new Counted(90, 90), new Counted()];
    silent.kept = async () => {
      throw new Error("FATAL Error: Failed: database has been invalidated");
    };
    const { parts } = shared([silent, second]);

    await parts[1].work();

    expect(second.limits).toEqual([128]);
  });

  test("one that is closed leaves its part to the others, and is asked for nothing any more", async () => {
    const [first, second] = [new Counted(), new Counted()];
    const { memory, parts } = shared([first, second]);
    const over = await parts[0].work();
    await parts[1].work();

    over();
    parts[0].closed();
    await idle(memory);

    expect(second.limits.at(-1)).toBe(128);
    expect(first.limits).toEqual([128, 64]);
  });

  test("one that is open again is told its part anew", async () => {
    const only = new Counted();
    const { memory, parts } = shared([only]);
    (await parts[0].work())();
    parts[0].closed();
    await idle(memory);

    parts[0].opened();
    await parts[0].work();

    expect(only.limits).toEqual([128, 128]);
  });

  test("one that is open again beside a work of before is told its part anew, and comes down again once it is idle", async () => {
    const [first, second] = [new Counted(), new Counted()];
    const { memory, parts } = shared([first, second]);
    const over = await parts[0].work();
    parts[0].closed();
    await idle(memory);
    parts[0].opened();
    (await parts[0].work())();
    expect(first.limits).toEqual([128, 128]);

    over();
    (await parts[1].work())();
    parts[0].closed();
    parts[0].opened();
    await parts[1].work();
    expect(first.limits).toEqual([128, 128, 1, 1]);
  });
});

test("no process waits for its databases to give way", async () => {
  const timers = spyOn(globalThis, "setTimeout");
  try {
    const { parts } = shared([new Counted()], container(A_WHILE_MS));
    (await parts[0].work())();

    expect(timers.mock.results).toHaveLength(1);
    expect((timers.mock.results[0].value as NodeJS.Timeout).hasRef()).toBe(false);
  } finally {
    timers.mockRestore();
  }
});

describe("a database after its last work", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  /** What there is `ms` later, with every limit set that there was to set by then. */
  async function later(memory: SharedMemory, ms: number): Promise<void> {
    jest.advanceTimersByTime(ms);
    await memory.settled();
  }

  test("keeps its part for a second beside one that is at work", async () => {
    const [first, second] = [new Counted(), new Counted()];
    const { memory, parts } = shared([first, second], container());
    await parts[1].work();
    for (let run = 0; run < 3; run += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
      (await parts[0].work())();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await later(memory, 999);
    }
    expect([first.limits, second.limits]).toEqual([
      [1, 64],
      [128, 64],
    ]);

    await later(memory, 1);
    expect([first.limits, second.limits]).toEqual([
      [1, 64, 1],
      [128, 64, 128],
    ]);
  });

  test("gives back what it only cached a second later, where no other one works too, and keeps every table it has in memory", async () => {
    const [first, second] = [new Counted(100), new Counted()];
    const { memory, parts } = shared([first, second], container());
    (await parts[0].work())();

    await later(memory, 999);
    expect(first.limits).toEqual([128]);
    await later(memory, 1);
    expect(first.limits).toEqual([128, 101]);
    await later(memory, 60_000);
    expect([first.asked, first.limits]).toEqual([1, [128, 101]]);

    await parts[0].work();
    expect(first.limits).toEqual([128, 101, 128]);
  });

  test("gives it back a second after the last work, however long ago the ones before it were", async () => {
    const only = new Counted();
    const { memory, parts } = shared([only], container());
    for (let run = 0; run < 3; run += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
      (await parts[0].work())();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await later(memory, 600);
    }
    expect(only.limits).toEqual([128]);

    await later(memory, 400);
    expect(only.limits).toEqual([128, 1]);
  });

  test("whose work begins as it gives way has its part before that work runs", async () => {
    const only = new Counted();
    const { parts } = shared([only], container());
    (await parts[0].work())();
    jest.advanceTimersByTime(1_000);

    await parts[0].work();

    expect(only.limits).toEqual([128, 1, 128]);
  });

  test("is asked for nothing once it is closed", async () => {
    const only = new Counted();
    const { memory, parts } = shared([only], container());
    (await parts[0].work())();
    await later(memory, 999);
    parts[0].closed();

    await later(memory, 60_000);

    expect([only.asked, only.limits]).toEqual([0, [128]]);
  });
});
