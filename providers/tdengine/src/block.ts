/**
 * One block of a result: its shape, checked whole before a row is built, and its rows, each built only when it is
 * asked for, so a block that is passed over costs its transfer alone.
 *
 * All numbers are little endian. A block is a head of 28 bytes, a type and four bytes more for each column, the length
 * of each column's data, the columns, and one byte that says nothing of the values. A column of a fixed type is a
 * bitmap, one bit a row and 1 for null, and its values. One of a variable type is an offset for each row, -1 for null,
 * and the data, where each value has its length in front.
 */
import { unreadable } from "./errors";
import type { HeadColumn } from "./session";
import { type ValueType, valueType } from "./values";

const LENGTH_AT = 4;
const ROWS_AT = 8;
const COLUMNS_AT = 12;
const HEAD_BYTES = 28;
const TYPE_BYTES = 5;
const LENGTH_BYTES = 4;
const OFFSET_BYTES = 4;
const TAIL_BYTES = 1;

export interface Block {
  readonly rows: number;
  /** The cells of the row at `index`, which is one of them. */
  row(index: number): unknown[];
}

interface BlockColumn {
  readonly head: HeadColumn;
  readonly type: ValueType | undefined;
  /** Where its bitmap or its offsets start. */
  readonly at: number;
  /** Where its data starts, and the bytes of it. */
  readonly data: number;
  readonly length: number;
}

function cellOf(bytes: Buffer, { head, type, at, data, length }: BlockColumn, index: number): unknown {
  if (type === undefined) return null;
  if ("size" in type) {
    const isNull = (bytes[at + (index >> 3)]! & (0x80 >> (index & 7))) !== 0;
    return isNull ? null : type.read(bytes, data + index * type.size, type.size, head);
  }
  const offset = bytes.readInt32LE(at + index * OFFSET_BYTES);
  if (offset === -1) return null;
  if (offset < 0 || offset + type.prefix > length) throw unreadable();
  const size = type.prefix === 2 ? bytes.readUInt16LE(data + offset) : bytes.readUInt32LE(data + offset);
  if (offset + type.prefix + size > length) throw unreadable();
  return type.read(bytes, data + offset + type.prefix, size, head);
}

/** Reads the shape of a block whose result has `columns`; every length in it lies inside `bytes` then. */
export function readBlock(bytes: Buffer, columns: readonly HeadColumn[]): Block {
  const count = columns.length;
  let at = HEAD_BYTES + count * (TYPE_BYTES + LENGTH_BYTES);
  if (count === 0 || bytes.length < at || bytes.readInt32LE(COLUMNS_AT) !== count) throw unreadable();
  const rows = bytes.readInt32LE(ROWS_AT);
  if (rows < 0 || bytes.readInt32LE(LENGTH_AT) !== bytes.length) throw unreadable();
  const read = columns.map((head, index): BlockColumn => {
    const length = bytes.readInt32LE(HEAD_BYTES + count * TYPE_BYTES + index * LENGTH_BYTES);
    if (length < 0 || bytes[HEAD_BYTES + index * TYPE_BYTES] !== head.type) throw unreadable();
    const type = valueType(head.type);
    const variable = type !== undefined && "prefix" in type;
    const data = at + (variable ? rows * OFFSET_BYTES : Math.ceil(rows / 8));
    if (type !== undefined && "size" in type && length < rows * type.size) throw unreadable();
    const column = { head, type, at, data, length };
    at = data + length;
    if (at > bytes.length) throw unreadable();
    return column;
  });
  if (at + TAIL_BYTES !== bytes.length) throw unreadable();
  return { rows, row: (index) => read.map((column) => cellOf(bytes, column, index)) };
}
