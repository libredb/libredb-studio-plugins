/**
 * The requests and answers of CUBRID's broker protocol, version 12, as bytes. Every number is big endian.
 *
 * A length the server states is compared with the bytes that are there before anything is taken for it, and a number of
 * columns, rows or elements with the least each of them takes. What an answer becomes can be many times its bytes, so
 * the values of one page are bounded by their number too.
 */
import { ROW_MAX_PARTS } from "@libredb/provider-sdk/calls";
import { MalformedError } from "./errors";

/** What a client asks of the broker's process, by the number the protocol gives it. */
export const FUNCTION = Object.freeze({
  endTransaction: 1,
  prepare: 2,
  execute: 3,
  closeHandle: 6,
  fetch: 8,
  schema: 9,
  version: 15,
  planText: 24,
  closeConnection: 31,
  readLob: 37,
});

/** The bytes in front of an answer: its length, which leaves these out, and the state of the connection. */
export const HEADER_BYTES = 8;
const STATE_BYTES = 4;
/** The state before the server stated one. */
export const FIRST_STATE = Buffer.from([0, 0xff, 0xff, 0xff]);

const MAX_COLUMNS = 8_192;
/** The least a column takes: its type, scale and precision, four empty texts and eight flags. */
const COLUMN_BYTES = 30;
const SHORT_COLUMN_BYTES = 11;
/** What a row takes beside its cells, which have a length of 4 bytes each: its place and an object's address. */
const ROW_BYTES = 12;
/** The most values of one page. The server fills one to about 16 KiB and with one row at least, so none comes near. */
const MAX_PAGE_VALUES = 1_000_000;

export const i32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(value);
  return bytes;
};
export const u8 = (value: number): Buffer => Buffer.of(value);
/** `text` with the NUL the server reads it to. */
export const ended = (text: Buffer): Buffer => Buffer.concat([text, u8(0)]);

/** A request, with the state the last answer carried. */
export function encodeRequest(fn: number, args: readonly Buffer[], state: Buffer): Buffer {
  const body = [u8(fn)];
  for (const arg of args) body.push(i32(arg.length), arg);
  const length = body.reduce((sum, part) => sum + part.length, 0);
  return Buffer.concat([i32(length), state, ...body]);
}

/** Reads what stands in `bytes`, from the first to the last. @throws {MalformedError} Where they end too early. */
export class ByteReader {
  private at = 0;

  constructor(private readonly bytes: Buffer) {}

  get left(): number {
    return this.bytes.length - this.at;
  }

  take(length: number): Buffer {
    if (length < 0 || length > this.left) throw new MalformedError();
    this.at += length;
    return this.bytes.subarray(this.at - length, this.at);
  }

  u8(): number {
    return this.take(1).readUInt8();
  }

  i16(): number {
    return this.take(2).readInt16BE();
  }

  i32(): number {
    return this.take(4).readInt32BE();
  }

  /** A number of things that take `least` bytes each. */
  count(least: number, most: number): number {
    const count = this.i32();
    if (count < 0 || count > most || count * least > this.left) throw new MalformedError();
    return count;
  }

  /** What reads the next `length` bytes, and no further. */
  within(length: number): ByteReader {
    return new ByteReader(this.take(length));
  }

  /** A text behind its length, without the NUL at its end. */
  text(): Buffer {
    return withoutNul(this.take(this.i32()));
  }
}

export function withoutNul(bytes: Buffer): Buffer {
  return bytes.at(-1) === 0 ? bytes.subarray(0, -1) : bytes;
}

/** What the server says of a request it refused. */
export interface ServerError {
  readonly code: number;
  readonly words: Buffer;
}

/** The answer behind its header: its number and what follows, or the server's refusal. */
export type Answer =
  | { readonly failed: false; readonly result: number; readonly body: ByteReader }
  | { readonly failed: true; readonly error: ServerError };

export function decodeAnswer(bytes: Buffer): Answer {
  const body = new ByteReader(bytes);
  const result = body.i32();
  if (result >= 0) return { failed: false, result, body };
  // A number below 0 says who refused it, the broker's process or the database, and the error's own code follows.
  const code = body.i32();
  const words = body.take(body.left);
  const end = words.indexOf(0);
  return { failed: true, error: { code, words: end === -1 ? words : words.subarray(0, end) } };
}

export type Collection = "SET" | "MULTISET" | "LIST";
const COLLECTIONS: Readonly<Record<number, Collection>> = Object.freeze({
  0x20: "SET",
  0x40: "MULTISET",
  0x60: "LIST",
});

/** The type of a value. */
export interface ValueType {
  readonly code: number;
  readonly collection?: Collection;
  /** The number of the encoding a text of it is stored in; 0 where the server states none. */
  readonly charset: number;
}

export interface ColumnFacts {
  readonly type: ValueType;
  readonly scale: number;
  readonly precision: number;
  readonly label: Buffer;
}

function readType(reader: ByteReader): ValueType {
  const first = reader.u8();
  // Every server this package signs in to marks a type of two bytes.
  if ((first & 0x80) === 0) throw new MalformedError();
  const collection = COLLECTIONS[first & 0x60];
  return { code: reader.u8(), ...(collection === undefined ? {} : { collection }), charset: first & 0x07 };
}

function readColumns(reader: ByteReader): readonly ColumnFacts[] {
  const count = reader.count(COLUMN_BYTES, MAX_COLUMNS);
  const columns: ColumnFacts[] = [];
  for (let index = 0; index < count; index++) {
    const type = readType(reader);
    const [scale, precision, label] = [reader.i16(), reader.i32(), reader.text()];
    // The column's own name and its table, whether it takes NULL, its default, and seven flags about its keys.
    reader.text();
    reader.text();
    reader.u8();
    reader.text();
    reader.take(7);
    columns.push({ type, scale, precision, label: Buffer.from(label) });
  }
  return columns;
}

/** What the server answers a question about its catalog with: a result to fetch, and how many rows it has. */
export interface CatalogResult {
  readonly prepared: Prepared;
  readonly total: number;
}

/** Such a result, whose columns have a shorter form than those of a statement. */
export function decodeCatalogResult(handle: number, reader: ByteReader): CatalogResult {
  const total = reader.i32();
  const count = reader.count(SHORT_COLUMN_BYTES, MAX_COLUMNS);
  const columns: ColumnFacts[] = [];
  for (let index = 0; index < count; index++) {
    const type = readType(reader);
    columns.push({ type, scale: reader.i16(), precision: reader.i32(), label: Buffer.from(reader.text()) });
  }
  return { prepared: { handle, type: STATEMENT.select, columns }, total };
}

/** What the server calls a statement, by the number of it. */
export const STATEMENT = Object.freeze({
  commit: 2,
  evaluate: 14,
  rollback: 16,
  insert: 20,
  select: 21,
  update: 22,
  delete: 23,
  call: 24,
  merge: 57,
});

/** A statement the server has read. */
export interface Prepared {
  readonly handle: number;
  readonly type: number;
  readonly columns: readonly ColumnFacts[];
}

export function decodePrepared(handle: number, reader: ByteReader): Prepared {
  // How long its result may be kept.
  reader.i32();
  const type = reader.u8();
  // Its parameters, and whether its rows can be changed in place.
  reader.i32();
  reader.u8();
  return { handle, type, columns: readColumns(reader) };
}

/** Reads a cell that is not NULL. */
export type ReadCell<Value> = (cell: ByteReader, type: ValueType, elements: Elements) => Value;

/** How many elements of collections the rest of a page may still have as values: one past them stays text. */
export interface Elements {
  left: number;
}

export interface Page<Value> {
  readonly rows: readonly (readonly (Value | null)[])[];
  /** Whether the server says that no row follows. */
  readonly last: boolean;
  readonly bytes: number;
}

/** The rows of an answer, the first of which is the result's row `from`, counted from 1. */
export function decodePage<Value>(
  reader: ByteReader,
  columns: readonly ColumnFacts[],
  from: number,
  read: ReadCell<Value>,
): Page<Value> {
  const bytes = reader.left;
  const most = columns.length === 0 ? 0 : Math.floor(MAX_PAGE_VALUES / columns.length);
  const count = reader.count(ROW_BYTES + 4 * columns.length, most);
  const elements = { left: ROW_MAX_PARTS };
  const rows: (Value | null)[][] = [];
  for (let index = 0; index < count; index++) {
    if (reader.i32() !== from + index) throw new MalformedError();
    reader.take(8);
    rows.push(columns.map(({ type }) => readCell(reader, type, elements, read)));
  }
  return { rows, last: reader.left > 0 && reader.u8() === 1, bytes };
}

function readCell<Value>(reader: ByteReader, type: ValueType, elements: Elements, read: ReadCell<Value>): Value | null {
  const length = reader.i32();
  if (length === -1) return null;
  const cell = reader.within(length);
  // A column whose type is known with its value alone, as the result of CALL is, has the type in each cell.
  return read(cell, type.code === 0 && type.collection === undefined ? readType(cell) : type, elements);
}

export interface Executed<Value> {
  /** The rows of the result, or the rows a statement changed. */
  readonly total: number;
  /** Whether the text goes on behind the statement that ran. */
  readonly more: boolean;
  readonly page?: Page<Value>;
}

/** What EXECUTE answered, with the first page where one was asked for. */
export function decodeExecuted<Value>(
  total: number,
  reader: ByteReader,
  columns: readonly ColumnFacts[] | undefined,
  read: ReadCell<Value>,
): Executed<Value> {
  // Whether a result the client keeps is still good, which is never asked.
  reader.u8();
  // One entry for each statement that ran: its type, its rows, an object's address and two times.
  const RESULT_BYTES = 1 + 4 + 8 + 8;
  const results = reader.count(RESULT_BYTES, MAX_COLUMNS);
  reader.take(results * RESULT_BYTES);
  const more = reader.u8() === 1;
  if (more) {
    reader.i32();
    reader.u8();
    reader.i32();
    reader.u8();
    readColumns(reader);
  }
  // The number of a shard.
  reader.i32();
  if (columns === undefined) return { total, more };
  if (reader.i32() < 0) throw new MalformedError();
  return { total, more, page: decodePage(reader, columns, 1, read) };
}
