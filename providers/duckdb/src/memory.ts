/**
 * What DuckDB may take of this process's memory, and how the databases open in it share that.
 *
 * DuckDB runs inside Studio's process, and gives each database a limit of its own: 80% of the memory there is. One sort
 * over a large table, or a few databases together, then took all that the container has, and the kernel ended the
 * process for everybody who used it. So the databases of the process share one budget: half of its memory less 160 MiB,
 * or an eighth of it where that is more. The rest is Studio's own, and what DuckDB takes beside the limit it is given:
 * the rows of a result on their way to the reader, up to three vectors of 2,048 of them.
 *
 * THE BUDGET BELONGS TO THE DATABASES AT WORK, in equal parts. A small part is worse than a slow statement: with 32 MiB
 * an insert of 2,000,000 keyed rows runs out of memory while it commits, and DuckDB gives the whole database up for it.
 * So a database that stands idle gives way to the ones at work, and what a statement may take depends on what runs
 * beside it, never on what ran a moment before. The tables it has in memory alone, which it would have to write to
 * disk, it keeps up to an equal part, and the ones at work share what is left.
 *
 * WHAT A DATABASE CACHED OF ITS FILE it drops a second after its last statement, whether another one works or not: that
 * can be the whole budget, which the rest of the server may need. Dropping it takes a few milliseconds, and the system
 * keeps the file in a cache of its own as long as there is room, so the next statement mostly reads it from there.
 *
 * A database may hold more than it is asked to come down to: an index is only partly given back, an open transaction
 * not at all, and one whose temporary directory cannot be written keeps every table. It then refuses its new limit and
 * goes on with the old one, what it holds is counted, and nobody's statement fails for it.
 */
import * as os from "node:os";

const MIB = 2 ** 20;

/**
 * What Studio has of the first half of the memory. It leaves the databases 96 MiB in a container of 512. Measured there
 * with ten people who all read large results at once, of a database server and of a DuckDB file: the process was ended
 * in 6 of 12 runs where the databases had 128 MiB, in 5 of 31 with 112 and in 1 of 43 with 96. A page of 500 rows then
 * opens where they hold up to 17 KB each, and one of 24 KB with 112.
 */
const RESERVED_BYTES = 160 * MIB;

/** What an idle database has beside the tables it keeps. */
const IDLE_BYTES = MIB;

/**
 * The part of the budget that gives a database work for one more thread. Every thread takes memory of its own: within
 * 128 MiB a sort of 8,000,000 texts fails with 24 threads, and passes with 16 and fewer.
 */
const THREAD_BYTES = 32 * MIB;

/**
 * How long a database keeps its part after its last statement: a moment, in which a reader goes on to the next one.
 * Another database that begins to work meanwhile has it at once.
 */
const IDLE_MS = 1_000;

/** The memory this process may use: the machine's, or the container's limit where there is one. */
function serverMemory(): number {
  // Where nothing limits the process, the answer is 0 or more than any machine has.
  return Math.min(os.totalmem(), process.constrainedMemory() || Infinity);
}

/** What the shared memory asks an open database. */
export interface DatabaseMemory {
  /** The bytes of what it has in memory alone, so that it cannot drop them: its in-memory tables and its indexes. */
  kept(): Promise<number>;
  /** Sets the most it may take. It rejects where the database cannot come down to that, having given back what it can. */
  limit(bytes: number): Promise<void>;
}

/** One database's part of the shared memory. */
export interface MemoryPart {
  /** The database is open, with the whole budget as the limit it was opened with. */
  opened(): void;
  /** Work begins on the open database. Settles once it has its part, and answers the function that ends the work. */
  work(): Promise<() => void>;
  /** The database is closed. */
  closed(): void;
}

/** The memory that the DuckDB databases of one process share. */
export class SharedMemory {
  /** What all of them may take together, which is also the limit each one is opened with. */
  readonly budget: number;
  /** The threads each one is opened with: as many as the process has processors, where the budget has work for them. */
  readonly threads: number;
  private readonly open = new Set<Part>();
  /** The last division of the budget, after which the next one runs. It never rejects. */
  private division: Promise<void> = Promise.resolve();

  constructor(
    total: number = serverMemory(),
    readonly idleMs: number = IDLE_MS,
  ) {
    this.budget = Math.floor(Math.max(total / 8, total / 2 - RESERVED_BYTES));
    this.threads = Math.min(os.availableParallelism(), Math.max(1, Math.floor(this.budget / THREAD_BYTES)));
  }

  /** The part of `database`, which has one while it is open. */
  part(database: DatabaseMemory): MemoryPart {
    return new Part(this, this.open, database);
  }

  /** Settles once every limit is set that there was to set, so no database is asked for anything. */
  settled(): Promise<void> {
    return this.division;
  }

  /** Divides the budget anew, once the divisions before it are done. */
  divide(): Promise<void> {
    return this.next(() => this.setLimits());
  }

  /**
   * Has `part`, which is idle, drop what it cached, and gives the ones at work what is free then. A work that begins on
   * it meanwhile waits for that and has its part then.
   */
  release(part: Part): Promise<void> {
    void this.next(async () => void (await part.rest(Infinity)));
    return this.divide();
  }

  private next(step: () => Promise<void>): Promise<void> {
    this.division = this.division.then(step);
    return this.division;
  }

  private async setLimits(): Promise<void> {
    const parts = [...this.open];
    const busy = parts.filter((part) => part.isBusy);
    if (busy.length === 0) return;
    const equal = this.budget / parts.length;
    const held = await Promise.all(parts.filter((part) => !part.isBusy).map((part) => part.rest(equal)));
    const left = held.reduce((rest, bytes) => rest - bytes, this.budget);
    const each = Math.floor(Math.max(equal, left / busy.length));
    // The ones that come down first, so that the limits together pass the budget at no time.
    await Promise.all(busy.filter((part) => part.limit > each).map((part) => part.set(each)));
    await Promise.all(busy.filter((part) => part.limit < each).map((part) => part.set(each)));
  }
}

class Part implements MemoryPart {
  /** The limit it took last, 0 until it was told one. */
  limit = 0;
  private works = 0;
  /** What it was last asked to come down to while it is idle, and what it went on holding. */
  private rested: { readonly most: number; readonly held: number } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly memory: SharedMemory,
    private readonly open: Set<Part>,
    private readonly database: DatabaseMemory,
  ) {}

  /** Whether the database is one of those at work, which share the budget. */
  get isBusy(): boolean {
    return this.works > 0;
  }

  opened(): void {
    this.open.add(this);
    this.limit = 0;
    this.rested = undefined;
  }

  async work(): Promise<() => void> {
    clearTimeout(this.timer);
    this.works += 1;
    // A work beside another has the part of that one, which may still be on its way, unless the database is just open.
    if (this.works > 1 && this.limit > 0) await this.memory.settled();
    else await this.memory.divide();
    let isOver = false;
    return () => {
      if (isOver) return;
      isOver = true;
      this.works -= 1;
      if (this.works > 0) return;
      this.rested = undefined;
      this.timer = setTimeout(() => void this.memory.release(this), this.memory.idleMs);
      // It keeps no process alive.
      this.timer.unref();
    };
  }

  closed(): void {
    clearTimeout(this.timer);
    this.open.delete(this);
    void this.memory.divide();
  }

  /**
   * Has the idle database drop what it cached, and write its in-memory tables to disk beyond `most` bytes. Answers what
   * it goes on holding. One that came down that far before is not asked again.
   */
  async rest(most: number): Promise<number> {
    if (this.rested !== undefined && most >= Math.min(this.rested.most, this.rested.held)) return this.rested.held;
    let held = Math.min(await this.kept(), most);
    // What it still holds after a refusal is all that it cannot give back.
    if (!(await this.set(Math.ceil(held) + IDLE_BYTES))) held = await this.kept();
    this.rested = { most, held };
    return held;
  }

  /** Sets the database's limit, and answers whether it took it (the header says when one does not). */
  async set(bytes: number): Promise<boolean> {
    try {
      await this.database.limit(bytes);
      this.limit = bytes;
      return true;
    } catch {
      return false;
    }
  }

  /** What the database cannot drop: nothing where it does not answer, since DuckDB has given it up then. */
  private async kept(): Promise<number> {
    try {
      return await this.database.kept();
    } catch {
      return 0;
    }
  }
}
