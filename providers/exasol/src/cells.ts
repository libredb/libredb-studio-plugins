/**
 * A message of the server read where it stands, in one pass over its bytes: a member the package knows is handed to
 * its reader, any other is passed over, and of the lists of cells only their starts are kept. A row is made when it is
 * asked for, so the largest message costs its own bytes and one number for each column.
 */
import { unreadable } from "./errors";

/** How deep a value the package does not know may go. */
const MAX_DEPTH = 16;
/** The most columns a result has on the server. */
export const MAX_COLUMNS = 10_000;

const QUOTE = 0x22;
const COMMA = 0x2c;
const COLON = 0x3a;
const BACKSLASH = 0x5c;
const OPEN_LIST = 0x5b;
const CLOSE_LIST = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** What a cell that is no NULL and no boolean becomes, from its text, or from the digits of a number. */
export type CellReader = (text: string, isNumber: boolean) => unknown;

function isSpace(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;
}

/** Whether a byte is one of a number, or of true, false and null. */
function isPlain(byte: number | undefined): boolean {
  if (byte === undefined) return false;
  return (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x30 && byte <= 0x39) || [0x2b, 0x2d, 0x2e, 0x45].includes(byte);
}

/** The place behind the text that opens at `at`. */
function textEnd(bytes: Buffer, at: number): number {
  for (let next = at + 1; next < bytes.length; next += 1) {
    const byte = bytes[next];
    if (byte === QUOTE) return next + 1;
    if (byte === BACKSLASH) next += 1;
  }
  throw unreadable();
}

/** The place behind the number or the word that starts at `at`. */
function plainEnd(bytes: Buffer, at: number): number {
  let next = at;
  while (isPlain(bytes[next])) next += 1;
  if (next === at) throw unreadable();
  return next;
}

function parsed(bytes: Buffer, from: number, to: number): unknown {
  try {
    return JSON.parse(bytes.toString("utf8", from, to));
  } catch {
    throw unreadable();
  }
}

/** The cells of a message, column by column on the wire and row by row to the reader. */
export class Cells {
  /** For each column, where the cell of the next row starts and where it ends once it was looked for. */
  readonly #from: Uint32Array;
  readonly #to: Uint32Array;
  #found = false;

  constructor(
    private readonly bytes: Buffer,
    starts: readonly number[],
    /** How many rows are left. */
    private rows: number,
  ) {
    this.#from = Uint32Array.from(starts);
    this.#to = new Uint32Array(starts.length);
  }

  get left(): number {
    return this.rows;
  }

  /** The bytes the next row has here, which is there. */
  size(): number {
    let size = 0;
    for (let column = 0; column < this.#from.length; column += 1) {
      this.#find(column);
      size += this.#to[column]! - this.#from[column]!;
    }
    this.#found = true;
    return size;
  }

  /** The next row, which is there, with one reader for each column. */
  take(readers: readonly CellReader[]): unknown[] {
    if (!this.#found) this.size();
    this.#found = false;
    const row = readers.map((read, column) => this.#cell(column, read));
    for (let column = 0; column < this.#from.length; column += 1) this.#step(column, this.rows === 1);
    this.rows -= 1;
    return row;
  }

  /** Passes over `count` rows, which are there, and makes nothing of them. */
  pass(count: number): void {
    this.#found = false;
    for (let column = 0; column < this.#from.length; column += 1) {
      for (let left = this.rows; left > this.rows - count; left -= 1) {
        this.#find(column);
        this.#step(column, left === 1);
      }
    }
    this.rows -= count;
  }

  #find(column: number): void {
    let at = this.#from[column]!;
    while (isSpace(this.bytes[at])) at += 1;
    this.#from[column] = at;
    this.#to[column] = this.bytes[at] === QUOTE ? textEnd(this.bytes, at) : plainEnd(this.bytes, at);
  }

  /** Goes on to the cell behind the one that was found; behind the last one the list ends. */
  #step(column: number, isLast: boolean): void {
    let at = this.#to[column]!;
    while (isSpace(this.bytes[at])) at += 1;
    if (this.bytes[at] !== (isLast ? CLOSE_LIST : COMMA)) throw unreadable();
    this.#from[column] = at + 1;
  }

  #cell(column: number, read: CellReader): unknown {
    const [from, to] = [this.#from[column]!, this.#to[column]!];
    if (this.bytes[from] === QUOTE) {
      // Looked for in the cell alone: a message without one would be searched to its end for every cell.
      if (!this.bytes.subarray(from, to).includes(BACKSLASH))
        return read(this.bytes.toString("utf8", from + 1, to - 1), false);
      return read(parsed(this.bytes, from, to) as string, false);
    }
    const text = this.bytes.toString("latin1", from, to);
    if (text === "null") return null;
    if (text === "true" || text === "false") return text === "true";
    if (!NUMBER.test(text)) throw unreadable();
    return read(text, true);
  }
}

/** Where each list of a message's cells starts; all of them have `rows` cells. */
export interface CellLists {
  readonly starts: readonly number[];
  readonly rows: number;
}

/** One pass over a message. */
export class Walk {
  #at = 0;

  constructor(readonly bytes: Buffer) {}

  /** Reads an object: each member `readers` names by its reader, once at the most, and any other passed over. */
  object(readers: Readonly<Record<string, () => void>>): void {
    const seen = new Set<string>();
    this.#expect(OPEN_OBJECT);
    if (this.#takes(CLOSE_OBJECT)) return;
    do {
      const name = this.#text();
      this.#expect(COLON);
      if (!Object.hasOwn(readers, name)) {
        this.#pass();
        continue;
      }
      if (seen.has(name)) throw unreadable();
      seen.add(name);
      readers[name]!();
    } while (this.#takes(COMMA));
    this.#expect(CLOSE_OBJECT);
  }

  /** Reads a list, each item by `read`. */
  list(read: () => void): void {
    this.#expect(OPEN_LIST);
    if (this.#takes(CLOSE_LIST)) return;
    do read();
    while (this.#takes(COMMA));
    this.#expect(CLOSE_LIST);
  }

  /** A value of at most `most` bytes, made whole. */
  value(most: number): unknown {
    this.#space();
    const from = this.#at;
    this.#pass();
    if (this.#at - from > most) throw unreadable();
    return parsed(this.bytes, from, this.#at);
  }

  /** The lists of cells, one for each column, of which only the starts are kept. */
  cells(): CellLists {
    const starts: number[] = [];
    let rows: number | undefined;
    this.list(() => {
      this.#expect(OPEN_LIST);
      starts.push(this.#at);
      const count = this.#cellsOfColumn();
      if (starts.length > MAX_COLUMNS || (rows !== undefined && count !== rows)) throw unreadable();
      rows = count;
    });
    return { starts, rows: rows ?? 0 };
  }

  /** The end of the message, behind which nothing stands. */
  end(): void {
    this.#space();
    if (this.#at !== this.bytes.length) throw unreadable();
  }

  #space(): void {
    while (isSpace(this.bytes[this.#at])) this.#at += 1;
  }

  #takes(byte: number): boolean {
    this.#space();
    if (this.bytes[this.#at] !== byte) return false;
    this.#at += 1;
    return true;
  }

  #expect(byte: number): void {
    if (!this.#takes(byte)) throw unreadable();
  }

  #text(): string {
    this.#space();
    if (this.bytes[this.#at] !== QUOTE) throw unreadable();
    const from = this.#at;
    this.#at = textEnd(this.bytes, from);
    return parsed(this.bytes, from, this.#at) as string;
  }

  /** Counts the cells of a list that has opened, and goes behind its end. What each cell is, is seen as it is read. */
  #cellsOfColumn(): number {
    const { bytes } = this;
    if (this.#takes(CLOSE_LIST)) return 0;
    for (let count = 1; ; this.#at += 1) {
      const byte = bytes[this.#at];
      if (byte === QUOTE) this.#at = textEnd(bytes, this.#at) - 1;
      else if (byte === COMMA) count += 1;
      else if (byte === CLOSE_LIST) {
        this.#at += 1;
        return count;
      } else if (!isPlain(byte) && !isSpace(byte)) throw unreadable();
    }
  }

  /** Passes over one value, whatever it holds. */
  #pass(): void {
    const { bytes } = this;
    const open: number[] = [];
    do {
      this.#space();
      const byte = bytes[this.#at];
      if (byte === QUOTE) this.#at = textEnd(bytes, this.#at);
      else if (byte === OPEN_LIST || byte === OPEN_OBJECT) {
        if (open.push(byte) > MAX_DEPTH) throw unreadable();
        this.#at += 1;
      } else if (byte === CLOSE_LIST || byte === CLOSE_OBJECT) {
        if (open.pop() !== (byte === CLOSE_LIST ? OPEN_LIST : OPEN_OBJECT)) throw unreadable();
        this.#at += 1;
      } else if (open.length > 0 && (byte === COMMA || byte === COLON)) this.#at += 1;
      else this.#at = plainEnd(bytes, this.#at);
    } while (open.length > 0);
  }
}
