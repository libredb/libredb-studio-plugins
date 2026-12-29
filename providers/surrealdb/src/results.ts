/**
 * One statement's values as rows under columns. A record's members are its cells, and one it lacks is no cell; a value
 * that is no object stands in a column of its own. A column comes with the first row that has it, so a result adds
 * columns while it is read.
 */
import { type Column, encodedRowBytesWithin, readerSource, type ResultSource } from "@libredb/provider-sdk/calls";
import { SurrealdbError } from "./errors";
import { cellOf, membersOf, typeOf } from "./values";
import type { WireValue } from "./wire-value";

const MAX_COLUMNS = 10_000;
const TOO_MANY_COLUMNS = `The records have more than ${MAX_COLUMNS.toLocaleString("en-US")} different members, the most one result holds. Select fewer.`;
/** The column of a value that is no object. */
const VALUE = "value";
/**
 * The rows made at once: each is as wide as all the columns, so a message of many small records and one wide one is
 * not turned into rows whole.
 */
const ROWS_AT_ONCE = 256;

export interface Rows {
  readonly rows: readonly (readonly unknown[])[];
  readonly newColumns: readonly Column[];
}

/** The members of a value as a row has them. */
function cellsOf(value: WireValue): readonly (readonly [string, WireValue])[] {
  return value.value === "object" ? membersOf(value.object ?? {}) : [[VALUE, value]];
}

/** Turns the values of one result into rows, a part at a time. */
export class RowMaker {
  private readonly places = new Map<string, number>();

  /** The rows of `values`, at most `ROWS_AT_ONCE` of them. */
  private part(values: readonly WireValue[]): Rows {
    const records = values.map(cellsOf);
    const first = this.places.size === 0 ? records[0]?.findIndex(([name]) => name === "id") : undefined;
    const added = new Map<string, string | undefined>();
    if (first !== undefined && first > 0) added.set("id", undefined);
    for (const record of records) {
      for (const [name, value] of record) {
        if (!this.places.has(name) && added.get(name) === undefined) added.set(name, typeOf(value));
      }
    }
    if (this.places.size + added.size > MAX_COLUMNS) throw new SurrealdbError("query", TOO_MANY_COLUMNS);
    for (const name of added.keys()) this.places.set(name, this.places.size);
    const rows = records.map((record) => {
      const row = Array<unknown>(this.places.size).fill(undefined);
      for (const [name, value] of record) row[this.places.get(name) as number] = cellOf(value, 1);
      return row;
    });
    return { rows, newColumns: [...added].map(([name, type]) => (type === undefined ? { name } : { name, type })) };
  }

  *rows(values: readonly WireValue[]): Generator<Rows> {
    for (let at = 0; at < values.length; at += ROWS_AT_ONCE) yield this.part(values.slice(at, at + ROWS_AT_ONCE));
  }
}

/** What a row, and a list or a record inside a cell, takes in memory beside its text. */
const ROW_BYTES = 100;
const HOLDER_BYTES = 40;

/** The lists and records in a cell, itself among them. */
function holdersIn(cell: unknown): number {
  if (typeof cell !== "object" || cell === null || cell instanceof Uint8Array) return 0;
  let count = 1;
  for (const each of Array.isArray(cell) ? cell : Object.values(cell)) count += holdersIn(each);
  return count;
}

/** Room for held rows, which several results of one run share. */
export class Room {
  constructor(private left: number) {}

  /** The first of `rows` that fit, by what each takes once it is held: its text, and what is around that. */
  take(rows: Rows["rows"]): Rows["rows"] {
    for (const [at, row] of rows.entries()) {
      // The host measures a member the row lacks as a null.
      const cells = row.map((cell) => (cell === undefined ? null : cell));
      let bytes = encodedRowBytesWithin(cells, this.left);
      if (bytes <= this.left) {
        bytes += ROW_BYTES;
        for (const cell of cells) bytes += HOLDER_BYTES * holdersIn(cell);
      }
      if (bytes > this.left) return rows.slice(0, at);
      this.left -= bytes;
    }
    return rows;
  }
}

/** The rows of a statement that is read to its end before any is answered: those of the page, as far as room is. */
export class HeldRows {
  private readonly maker = new RowMaker();
  private readonly parts: Rows[] = [];
  private seen = 0;
  private kept = 0;
  private full = false;

  constructor(
    private readonly room: Room,
    private readonly offset: number,
    private readonly limit: number,
  ) {}

  add(values: readonly WireValue[]): void {
    const from = Math.max(this.offset - this.seen, 0);
    this.seen += values.length;
    if (this.full) return;
    const wanted = values.slice(from, from + this.limit - this.kept);
    for (const { rows, newColumns } of this.maker.rows(wanted)) {
      const taken = this.room.take(rows);
      if (taken.length > 0) this.parts.push({ rows: taken, newColumns });
      this.kept += taken.length;
      this.full = taken.length < rows.length;
      if (this.full) return;
    }
  }

  get count(): number {
    return this.kept;
  }

  /** Whether rows were left out because they had no room, and not because the page ends before them. */
  get cut(): boolean {
    return this.full;
  }

  /** Whether the statement answered more rows than are held here. */
  get partial(): boolean {
    return this.seen > this.kept;
  }

  source(): ResultSource {
    const [first, ...others] = this.parts;
    let next: Rows | undefined = first;
    const whole = this.partial || this.kept >= this.limit ? {} : { rowCount: this.kept, runsWhole: true as const };
    return readerSource(
      first?.newColumns ?? [],
      {
        async read() {
          const part = next;
          next = others.shift();
          const columns = part === first ? [] : (part?.newColumns ?? []);
          return {
            rows: part?.rows ?? [],
            done: next === undefined,
            ...(columns.length === 0 ? {} : { newColumns: columns }),
          };
        },
        async close() {
          next = undefined;
          others.length = 0;
        },
      },
      { sparseRows: true, ...whole },
    );
  }
}
