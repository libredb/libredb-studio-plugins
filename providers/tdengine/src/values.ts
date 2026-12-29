/**
 * The types of the server: how each stands in a block, what it is called and what a cell of it becomes. A number of a
 * type this table does not hold is a column whose cells are all null, with a notice that names the number.
 */
import type { HeadColumn } from "./session";

const ZERO = BigInt(0);
const TEN = BigInt(10);

/** Reads the value at `at`, which is there: `block.ts` has checked every length. */
type ReadCell = (bytes: Buffer, at: number, length: number, column: HeadColumn) => unknown;

interface FixedType {
  readonly word: string;
  /** The bytes of each value. */
  readonly size: number;
  readonly read: ReadCell;
}

interface VariableType {
  readonly word: string;
  /** The bytes of the length in front of each value. */
  readonly prefix: 2 | 4;
  readonly read: ReadCell;
}

export type ValueType = FixedType | VariableType;

/** A cell that no JSON number can say, told in a notice of its column. */
export const NOT_A_NUMBER = Symbol("a float that is no number");

/** A whole number as a number where it is one exactly, and as its digits otherwise. */
function whole(value: bigint): number | string {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : String(value);
}

/** The shortest number that is the same 32-bit float, so 0.1 stays 0.1. */
function shortestFloat(value: number): number {
  for (let digits = 6; digits < 9; digits += 1) {
    const short = Number(value.toPrecision(digits));
    if (Math.fround(short) === value) return short;
  }
  return Number(value.toPrecision(9));
}

function finite(value: number, shown: (value: number) => number = (same) => same): unknown {
  return Number.isFinite(value) ? shown(value) : NOT_A_NUMBER;
}

function scaled(value: bigint, scale: number): string {
  if (scale === 0) return String(value);
  const digits = String(value < ZERO ? -value : value).padStart(scale + 1, "0");
  return `${value < ZERO ? "-" : ""}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

/** The parts of a second in each precision of a time: milli, micro and nanoseconds. */
const TIME_DIGITS = [3, 6, 9] as const;
/** The first second of the year 1 and the last of the year 9999, which are as far as four digits of a year reach. */
const FIRST_SECOND = BigInt(-62_135_596_800);
const LAST_SECOND = BigInt(253_402_300_799);

/** A time as text in UTC, or as its number where its year has not four digits. */
function timeOf(value: bigint, precision: number): string {
  const digits = TIME_DIGITS[precision];
  if (digits === undefined) return String(value);
  const unit = TEN ** BigInt(digits);
  const rest = ((value % unit) + unit) % unit;
  const seconds = (value - rest) / unit;
  if (seconds < FIRST_SECOND || seconds > LAST_SECOND) return String(value);
  const day = new Date(Number(seconds) * 1_000).toISOString().slice(0, 19);
  return `${day}.${String(rest).padStart(digits, "0")}Z`;
}

/** Text in UTF-8, or its bytes where it is none. */
const readText: ReadCell = (bytes, at, length) => {
  const value = bytes.subarray(at, at + length);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
  } catch {
    return Uint8Array.from(value);
  }
};

/** Text of four bytes for each character, or its bytes where one of them is no character. */
const readWideText: ReadCell = (bytes, at, length) => {
  let text = "";
  for (let next = at; next + 4 <= at + length; next += 4) {
    const point = bytes.readUInt32LE(next);
    if (point > 0x10ffff) return Uint8Array.from(bytes.subarray(at, at + length));
    text += String.fromCodePoint(point);
  }
  return text;
};

const readBytes: ReadCell = (bytes, at, length) => Uint8Array.from(bytes.subarray(at, at + length));

const TYPES: ReadonlyMap<number, ValueType> = new Map<number, ValueType>([
  [1, { word: "BOOL", size: 1, read: (bytes, at) => bytes[at] !== 0 }],
  [2, { word: "TINYINT", size: 1, read: (bytes, at) => bytes.readInt8(at) }],
  [3, { word: "SMALLINT", size: 2, read: (bytes, at) => bytes.readInt16LE(at) }],
  [4, { word: "INT", size: 4, read: (bytes, at) => bytes.readInt32LE(at) }],
  [5, { word: "BIGINT", size: 8, read: (bytes, at) => whole(bytes.readBigInt64LE(at)) }],
  [6, { word: "FLOAT", size: 4, read: (bytes, at) => finite(bytes.readFloatLE(at), shortestFloat) }],
  [7, { word: "DOUBLE", size: 8, read: (bytes, at) => finite(bytes.readDoubleLE(at)) }],
  [8, { word: "VARCHAR", prefix: 2, read: readText }],
  [
    9,
    { word: "TIMESTAMP", size: 8, read: (bytes, at, _, { precision }) => timeOf(bytes.readBigInt64LE(at), precision) },
  ],
  [10, { word: "NCHAR", prefix: 2, read: readWideText }],
  [11, { word: "TINYINT UNSIGNED", size: 1, read: (bytes, at) => bytes.readUInt8(at) }],
  [12, { word: "SMALLINT UNSIGNED", size: 2, read: (bytes, at) => bytes.readUInt16LE(at) }],
  [13, { word: "INT UNSIGNED", size: 4, read: (bytes, at) => bytes.readUInt32LE(at) }],
  [14, { word: "BIGINT UNSIGNED", size: 8, read: (bytes, at) => whole(bytes.readBigUInt64LE(at)) }],
  [15, { word: "JSON", prefix: 2, read: readText }],
  [16, { word: "VARBINARY", prefix: 2, read: readBytes }],
  [
    17,
    {
      word: "DECIMAL",
      size: 16,
      read: (bytes, at, _, { scale }) =>
        scaled((bytes.readBigInt64LE(at + 8) << BigInt(64)) | bytes.readBigUInt64LE(at), scale),
    },
  ],
  [18, { word: "BLOB", prefix: 4, read: readBytes }],
  [19, { word: "MEDIUMBLOB", prefix: 4, read: readBytes }],
  [20, { word: "GEOMETRY", prefix: 2, read: readBytes }],
  [21, { word: "DECIMAL", size: 8, read: (bytes, at, _, { scale }) => scaled(bytes.readBigInt64LE(at), scale) }],
]);

export function valueType(type: number): ValueType | undefined {
  return TYPES.get(type);
}

/** The type of a column as the editor shows it, or undefined for one this package does not know. */
export function typeWord({ type, precision, scale }: HeadColumn): string | undefined {
  const word = TYPES.get(type)?.word;
  return word === "DECIMAL" ? `DECIMAL(${precision},${scale})` : word;
}
