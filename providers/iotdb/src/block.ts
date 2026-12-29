/**
 * One block of a result: its shape, checked whole before a cell is built, and its rows, built one after another as they
 * are asked for. A block that is passed over costs its transfer alone.
 *
 * All numbers are big endian. A block is the count of its value columns, a type byte for each, the count of its rows, an
 * encoding byte for its time and for each value column, and the columns, the time first. A column is a byte that says
 * whether nulls are marked, a bit for each row where they are, 1 for null and the highest bit first, and the values
 * that are not null, one behind another. A column of one value for all rows holds an encoding byte and that value. A
 * column of few values for many rows holds an encoding byte, a count of values and those, and then the count of the rows
 * and for each row the place of its value.
 */
import { IotdbError, unreadable } from "./errors";
import { type HeadColumn, TIME_PLACE } from "./session";
import { ENCODING, isSet, type Precision, type ValueType, valueType } from "./values";

const MAX_COLUMNS = 10_000;
const MAX_ROWS = 1_000_000;
/** The most one row may take. Only columns that name one place again reach it, since a message is no larger than this. */
const MAX_ROW_MIB = 64;
/** The encoding of a column whose rows all share one value. */
const REPEATED = 4;
/** The encoding of a column whose rows name their values by a place in a list. */
const LISTED = 5;
const SIZES: Readonly<Record<number, number>> = { [ENCODING.four]: 4, [ENCODING.eight]: 8 };

export interface Block {
  readonly rows: number;
  /** The bytes a row of it takes at the most. */
  readonly widest: number;
  /** Passes over the next `count` rows. */
  skip(count: number): void;
  /** The cells of the next row, which is there. */
  next(precision: Precision): unknown[];
}

/** A column where it stands in its block, its lengths checked. */
interface Shape {
  readonly encoding: number;
  readonly repeated: boolean;
  /** Where the bits that mark a null start, undefined where no row is null. */
  readonly nulls: number | undefined;
  /** Where the values start. */
  readonly values: number;
  /** The bytes of its largest value. */
  readonly widest: number;
  /** How many values it lists, and where the place of the first row's value stands, for a column that lists them. */
  readonly list?: { readonly count: number; readonly places: number };
}

const ONES = Uint8Array.from({ length: 256 }, (_, byte) => byte.toString(2).replaceAll("0", "").length);

/** How many of the first `count` bits from `from` on are set. */
function countSet(bytes: Buffer, from: number, count: number): number {
  let sum = 0;
  const whole = count >> 3;
  for (let at = from; at < from + whole; at += 1) sum += ONES[bytes[at]!]!;
  for (let index = whole * 8; index < count; index += 1) sum += isSet(bytes, from * 8 + index) ? 1 : 0;
  return sum;
}

/** Reads the shape of the column at `start` and where the next one starts. */
function shapeOf(bytes: Buffer, start: number, encoding: number, rows: number): { shape: Shape; end: number } {
  let at = start;
  const take = (count: number): number => {
    if (count < 0 || count > bytes.length - at) throw unreadable();
    at += count;
    return at - count;
  };
  if (encoding === REPEATED) {
    const inner = bytes[take(1)]!;
    if (inner === REPEATED || inner === LISTED) throw unreadable();
    const one = shapeOf(bytes, at, inner, 1);
    return { shape: { ...one.shape, repeated: true }, end: one.end };
  }
  if (encoding === LISTED) {
    const inner = bytes[take(1)]!;
    if (inner === REPEATED || inner === LISTED) throw unreadable();
    const count = bytes.readInt32BE(take(4));
    if (count < 0 || count > MAX_ROWS) throw unreadable();
    const values = shapeOf(bytes, at, inner, count);
    at = values.end;
    if (bytes.readInt32BE(take(4)) !== rows) throw unreadable();
    const places = take(rows * 4);
    for (let place = places; place < at; place += 4) if (bytes.readUInt32BE(place) >= count) throw unreadable();
    return { shape: { ...values.shape, list: { count, places } }, end: at };
  }
  const nulls = bytes[take(1)] === 0 ? undefined : take(Math.ceil(rows / 8));
  const values = at;
  let widest = 1;
  if (encoding === ENCODING.bits) take(Math.ceil(rows / 8));
  else {
    const count = rows - (nulls === undefined ? 0 : countSet(bytes, nulls, rows));
    const size = SIZES[encoding];
    if (size !== undefined) {
      take(count * size);
      widest = size;
    } else if (encoding === ENCODING.bytes) {
      for (let index = 0; index < count; index += 1) {
        const length = bytes.readInt32BE(take(4));
        take(length);
        if (length > widest) widest = length;
      }
    } else throw unreadable();
  }
  return { shape: { encoding, repeated: false, nulls, values, widest }, end: at };
}

/** The cells of one column, one row after another. */
class Cursor {
  /** Which row is next, and where the next value that is not null starts. */
  #index = 0;
  #next: number;
  /** Where the value of the row that was passed last stands. */
  #at = 0;
  #length = 0;
  #shared: { readonly cell: unknown } | undefined;
  #listed: readonly unknown[] | undefined;

  constructor(
    private readonly bytes: Buffer,
    private readonly shape: Shape,
    private readonly type: ValueType | undefined,
  ) {
    this.#next = shape.values;
  }

  next(precision: Precision): unknown {
    const { list } = this.shape;
    if (list !== undefined) {
      this.#listed ??= this.#readList(list.count, precision);
      const place = this.bytes.readInt32BE(list.places + 4 * this.#index);
      this.#index += 1;
      return this.#listed[place];
    }
    if (!this.shape.repeated) return this.#read(precision);
    this.#shared ??= { cell: this.#read(precision) };
    return this.#shared.cell;
  }

  skip(count: number): void {
    if (this.shape.list !== undefined) this.#index += count;
    if (this.shape.list !== undefined || this.shape.repeated || this.type === undefined) return;
    for (let left = count; left > 0; left -= 1) this.#pass();
  }

  /** Goes on to the next row, and answers whether this one has a value. */
  #pass(): boolean {
    const { nulls, encoding, values } = this.shape;
    const index = this.#index;
    this.#index += 1;
    if (nulls !== undefined && isSet(this.bytes, nulls * 8 + index)) return false;
    if (encoding === ENCODING.bits) {
      this.#at = values * 8 + index;
      return true;
    }
    const size = SIZES[encoding];
    this.#length = size ?? this.bytes.readInt32BE(this.#next);
    this.#at = size === undefined ? this.#next + 4 : this.#next;
    this.#next = this.#at + this.#length;
    return true;
  }

  /** Reads the values a column lists, which stand as those of a plain one do. */
  #readList(count: number, precision: Precision): readonly unknown[] {
    const plain = new Cursor(this.bytes, { ...this.shape, list: undefined }, this.type);
    return Array.from({ length: count }, () => plain.next(precision));
  }

  #read(precision: Precision): unknown {
    if (this.type === undefined || !this.#pass()) return null;
    return this.type.read(this.bytes, this.#at, this.#length, precision);
  }
}

/** Reads the shape of a block whose result has `columns`; every length in it lies inside `bytes` then. */
export function readBlock(bytes: Buffer, columns: readonly HeadColumn[]): Block {
  if (bytes.length < 4) throw unreadable();
  const count = bytes.readInt32BE(0);
  if (count < 0 || count > MAX_COLUMNS || bytes.length < 9 + 2 * count) throw unreadable();
  const rows = bytes.readInt32BE(4 + count);
  if (rows < 0 || rows > MAX_ROWS) throw unreadable();
  const encodings = bytes.subarray(8 + count, 9 + 2 * count);
  let at = 9 + 2 * count;
  let [widest, listed] = [0, 0];
  const shapes: Shape[] = [];
  for (const encoding of encodings) {
    const { shape, end } = shapeOf(bytes, at, encoding, rows);
    shapes.push(shape);
    widest += shape.widest;
    listed += shape.list?.count ?? 0;
    at = end;
  }
  if (at !== bytes.length) throw unreadable();
  // A listed null takes a bit of the block and a cell once it is read, so few bytes could list cells without an end.
  if (listed > Math.max(MAX_ROWS, rows * count)) throw unreadable();
  /** The bytes of a row as it is built, a place that is named again with each of its columns. */
  let built = 0;
  const cursors: Cursor[] = [];
  /** Which cursor reads a place as a type: the server sends a column that is named again once. */
  const known = new Map<string, number>();
  const cells = columns.map(({ type: word, place }) => {
    // The time stands in front of the value columns.
    const shape = shapes[place - TIME_PLACE];
    const type = valueType(word);
    if (shape === undefined || (type !== undefined && type.encoding !== shape.encoding)) throw unreadable();
    built += shape.widest;
    const key = `${place} ${word}`;
    const cell = known.get(key) ?? cursors.push(new Cursor(bytes, shape, type)) - 1;
    known.set(key, cell);
    return cell;
  });
  if (built > MAX_ROW_MIB * 1_048_576) {
    throw new IotdbError(
      "byte-budget-refusal",
      `One row of this result is larger than ${MAX_ROW_MIB} MiB, the most this package reads of one. Name fewer columns.`,
    );
  }
  return {
    rows,
    widest,
    skip(passed) {
      for (const cursor of cursors) cursor.skip(passed);
    },
    next(precision) {
      const read = cursors.map((cursor) => cursor.next(precision));
      return cells.map((cell) => read[cell]);
    },
  };
}
