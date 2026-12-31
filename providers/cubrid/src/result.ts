/**
 * The rows of a result, read as they are asked for: the first come with the statement, and the server puts as many into
 * each answer behind that as fit its own buffer. A large object comes as its place alone and is read by itself, once
 * Studio was told the size of a large one. A value is shown whole or refused, because a document that was cut looks
 * whole.
 */
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES, type RowBatch } from "@libredb/provider-sdk/calls";
import { binaryText } from "@libredb/provider-sdk/sql";
import { type Executed, type Page, type Prepared, withoutNul } from "./codec";
import { CubridError, MalformedError } from "./errors";
import { PREPARE, type Session } from "./session";
import { isLong, LongValue } from "./values";

/** The most one large object may be. */
export const LOB_MAX_BYTES = 16 * 1024 * 1024;
/** The most of a large object one request asks for. */
const LOB_PIECE = 1024 * 1024;

export type Row = readonly unknown[];

const megabytes = (bytes: number): string => `${Math.ceil((bytes / (1024 * 1024)) * 10) / 10} MiB`;

/** Reads a result from its first row to its last. */
export class RowReader {
  private readonly hasLongValues: boolean;
  private rows: readonly Row[] = [];
  /** The next of `rows` to be answered. */
  private at = 0;
  /** How many rows came from the server. */
  private came = 0;
  /** Whether Studio was told the size of the next row. */
  private told = false;
  /** How many bytes the answers with rows had, and the last of them. */
  bytes = 0;
  private pageBytes = 0;
  /** The columns, by their places, in which a row has a collection as text, since it has too many elements. */
  readonly textPlaces = new Set<number>();

  /** @throws {MalformedError} Where the first rows are none of this result's. */
  constructor(
    private readonly session: Session,
    private readonly prepared: Prepared,
    private readonly executed: Executed<unknown> & { readonly page: Page<unknown> },
    /** The most rows that are wanted. */
    private readonly most: number,
    private readonly signal: AbortSignal,
  ) {
    this.hasLongValues = prepared.columns.some(isLong);
    this.take(executed.page);
  }

  /** The next rows, at least one unless there are none, or the size of the next. */
  async read(): Promise<RowBatch> {
    if (this.at === this.rows.length && !this.last) {
      this.take(await this.session.fetchPage(this.prepared, this.came + 1, { signal: this.signal }));
    }
    if (this.hasLongValues) return this.readWithLongValues();
    // The server puts a row that is larger than its buffer into an answer of its own.
    if (this.pageBytes >= BATCH_MAX_BYTES && this.rows.length === 1 && !this.told) {
      this.told = true;
      return { rows: [], done: false, nextRowBytes: this.pageBytes };
    }
    this.told = false;
    const rows = this.rows.slice(this.at);
    this.at = this.rows.length;
    return { rows, done: this.last };
  }

  /** Whether the rows that came are the last that are wanted. */
  private get last(): boolean {
    return this.came >= Math.min(this.executed.total, this.most);
  }

  private take({ rows, bytes }: Page<unknown>): void {
    const { total } = this.executed;
    const wasLast = this.last;
    const kept = rows.slice(0, Math.max(0, this.most - this.came));
    this.came += rows.length;
    // A page without a row before the end would be asked for again and again.
    if (this.came > total || (rows.length === 0 && !wasLast)) {
      this.session.close();
      throw new MalformedError();
    }
    this.bytes += bytes;
    this.pageBytes = bytes;
    this.rows = kept;
    for (const [place, { type }] of this.prepared.columns.entries()) {
      if (type.collection !== undefined && kept.some((row) => typeof row[place] === "string")) {
        this.textPlaces.add(place);
      }
    }
    this.at = 0;
  }

  /** The next rows with their large objects, until they come to about a batch, or the size of a row that is one. */
  private async readWithLongValues(): Promise<RowBatch> {
    const rows: Row[] = [];
    let bytes = 0;
    for (; this.at < this.rows.length; this.at++) {
      const row = this.rows[this.at] as Row;
      const size = this.sizeOf(row);
      if (size >= BATCH_MAX_BYTES && !this.told) {
        this.told = true;
        return { rows, done: false, nextRowBytes: size };
      }
      if (rows.length > 0 && bytes + size > BATCH_MAX_BYTES) break;
      // oxlint-disable-next-line no-await-in-loop -- one value is read after another on the one connection.
      rows.push(await this.whole(row));
      this.told = false;
      bytes += size;
    }
    return { rows, done: this.last && this.at === this.rows.length };
  }

  /** What the large objects of `row` come to as they are shown. @throws {CubridError} Where that is more than is read. */
  private sizeOf(row: Row): number {
    let total = 0;
    for (const [index, value] of row.entries()) {
      if (!(value instanceof LongValue)) continue;
      total += value.holds === "binary" ? value.bytes * 2 : value.bytes;
      const most = PAGE_MAX_BYTES - BATCH_MAX_BYTES;
      if (value.bytes > LOB_MAX_BYTES || (value.holds === "binary" && value.bytes * 2 > most)) {
        throw new CubridError(
          "query",
          `Column ${this.nameOf(index)} holds a value of ${megabytes(value.bytes)}, more than Studio reads. Select a part of it with SUBSTRING(${value.holds === "binary" ? "BLOB_TO_BIT" : "CLOB_TO_CHAR"}(...)).`,
        );
      }
      if (total > most) {
        throw new CubridError(
          "query",
          `The large values of one row, up to column ${this.nameOf(index)}, come to more than Studio reads. Select fewer of them.`,
        );
      }
    }
    return total;
  }

  private nameOf(index: number): string {
    const label = this.prepared.columns[index]?.label ?? Buffer.alloc(0);
    return this.session.shown(this.session.charset.decode(withoutNul(label)));
  }

  private async whole(row: Row): Promise<Row> {
    const cells: unknown[] = [];
    for (const value of row) {
      // oxlint-disable-next-line no-await-in-loop -- one value is read after another on the one connection.
      cells.push(value instanceof LongValue ? await this.longValue(value) : value);
    }
    return cells;
  }

  private async longValue({ holds, bytes, locator, charset }: LongValue): Promise<string> {
    const pieces: Buffer[] = [];
    for (let have = 0; have < bytes;) {
      const wanted = Math.min(LOB_PIECE, bytes - have);
      // oxlint-disable-next-line no-await-in-loop -- each piece starts where the one before it ended.
      const piece = await this.session.readLob(locator, have, wanted, { signal: this.signal });
      if (piece.length === 0) {
        throw new CubridError("query", "A large object of this row ended before the length the server stated for it.");
      }
      have += piece.length;
      pieces.push(piece);
    }
    const whole = Buffer.concat(pieces);
    return holds === "binary" ? binaryText(whole) : charset.decode(whole);
  }
}

/** The most the answers of one read of the catalog are together. */
export const MAX_CATALOG_BYTES = 64 * 1024 * 1024;
/** The most values they hold together, each row counted as one more: a value of one byte takes many times that here. */
export const MAX_CATALOG_VALUES = 3_000_000;

const tooMuch = (what: string): CubridError =>
  new CubridError("query", `The server's answers to this read ${what}, which is more than Studio reads.`);

/** What one read of the catalog may still take, over every query it sends. */
export class ReadBudget {
  private bytes = MAX_CATALOG_BYTES;
  private values = MAX_CATALOG_VALUES;

  /** Takes `bytes` of answers with `rows` in them. */
  take(bytes: number, rows: readonly Row[]): void {
    this.bytes -= bytes;
    this.values -= rows.length * ((rows[0]?.length ?? 0) + 1);
    if (this.bytes < 0) throw tooMuch("are larger than 64 MiB together");
    if (this.values < 0) throw tooMuch(`hold more than ${MAX_CATALOG_VALUES} values together`);
  }
}

/** What a query of the package's own runs with. */
export interface Reading {
  readonly session: Session;
  readonly signal: AbortSignal;
  readonly budget: ReadBudget;
}

/** The rows of an answer with the names of their columns, which a newer server may have more of. */
export interface Table {
  readonly names: readonly string[];
  readonly rows: readonly Row[];
}

/** Every row of a query of the package's own, whose text bounds how many it answers. */
export async function queryRows(reading: Reading, statement: string): Promise<readonly Row[]> {
  return (await queryTable(reading, statement)).rows;
}

export async function queryTable({ session, signal, budget }: Reading, statement: string): Promise<Table> {
  const { charset } = session;
  const text = charset.encode(statement);
  // What the database's encoding cannot write is the name of nothing in it.
  if (text === undefined) return { names: [], rows: [] };
  let prepared: Prepared | undefined;
  try {
    prepared = await session.prepare(text, false, { signal }, PREPARE.plain);
    const executed = await session.execute(prepared, { signal, commits: false, fetches: true });
    const rows = await allRows({ session, signal, budget }, prepared, executed);
    return { names: prepared.columns.map(({ label }) => charset.decode(withoutNul(label))), rows };
  } finally {
    await endRead(session, prepared);
  }
}

/** Every row of the result of `prepared`. */
async function allRows(
  { session, signal, budget }: Reading,
  prepared: Prepared,
  { page, ...executed }: Executed<unknown>,
): Promise<readonly Row[]> {
  if (page === undefined) throw new MalformedError();
  const reader = new RowReader(session, prepared, { ...executed, page }, Number.POSITIVE_INFINITY, signal);
  const rows: Row[] = [];
  let counted = 0;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one read follows another.
    const batch = await reader.read();
    budget.take(reader.bytes - counted, batch.rows);
    counted = reader.bytes;
    for (const row of batch.rows) rows.push(row);
    if (batch.done) return rows;
  }
}

/** The rows the server answers its question about the foreign keys of `table`, which is `owner.name`, with. */
export async function foreignKeyRows({ session, signal, budget }: Reading, table: string): Promise<readonly Row[]> {
  const name = session.charset.encode(table);
  if (name === undefined) return [];
  let prepared: Prepared | undefined;
  try {
    const result = await session.foreignKeys(name, { signal });
    ({ prepared } = result);
    if (result.total <= 0) return [];
    const page = await session.fetchPage(prepared, 1, { signal });
    return await allRows({ session, signal, budget }, prepared, { total: result.total, more: false, page });
  } finally {
    await endRead(session, prepared);
  }
}

/** Ends what a read of the package's own left open on the server. */
export function endRead(session: Session, prepared: Prepared | undefined): Promise<void> {
  return session.tidy(async (asking) => {
    if (prepared !== undefined) await session.closeHandle(prepared, false, asking).catch(() => {});
    await session.end(false, asking);
  });
}
