/**
 * The types of the server: how the values of each stand in a block, and what a cell of one becomes. A word this table
 * does not hold is a column whose cells are all null, with a notice that names the type.
 */

/** The unit of the server's times. */
export type Precision = "ms" | "us" | "ns";

/** How the values of a column stand in a block, by the server's number: bits, four or eight bytes, or bytes of a length. */
export const ENCODING = Object.freeze({ bits: 0, four: 1, eight: 2, bytes: 3 });

/** Reads the value at the byte `at`, or at the bit `at` for bits, which is there: `block.ts` has checked every length. */
type ReadCell = (bytes: Buffer, at: number, length: number, precision: Precision) => unknown;

export interface ValueType {
  readonly encoding: number;
  readonly read: ReadCell;
}

/** A cell that no JSON number can say, told in a notice of its column. */
export const NOT_A_NUMBER = Symbol("a float that is no number");

/** Whether the bit at `at` is set, counted from the highest of the first byte. */
export function isSet(bytes: Buffer, at: number): boolean {
  return (bytes[at >> 3]! & (0x80 >> (at & 7))) !== 0;
}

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

/** The digits of a second's fraction in each unit of a time. */
const TIME_DIGITS: Readonly<Record<Precision, number>> = { ms: 3, us: 6, ns: 9 };
/** The first second of the year 1 and the last of the year 9999, which are as far as four digits of a year reach. */
const FIRST_SECOND = BigInt(-62_135_596_800);
const LAST_SECOND = BigInt(253_402_300_799);

/** A time as text in UTC, or as its number where its year has not four digits. */
function timeOf(value: bigint, precision: Precision): string {
  const digits = TIME_DIGITS[precision];
  const unit = BigInt(10 ** digits);
  const rest = ((value % unit) + unit) % unit;
  const seconds = (value - rest) / unit;
  if (seconds < FIRST_SECOND || seconds > LAST_SECOND) return String(value);
  const day = new Date(Number(seconds) * 1_000).toISOString().slice(0, 19);
  return `${day}.${String(rest).padStart(digits, "0")}Z`;
}

/** A day the server holds as the number its digits make, such as 20260228, or that number where it is no day. */
function dayOf(value: number): string {
  const [, year, month, day] = /^(\d{4})(\d\d)(\d\d)$/.exec(String(value)) ?? [];
  return year === undefined ? String(value) : `${year}-${month}-${day}`;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Text in UTF-8, or its bytes where it is none. */
const readText: ReadCell = (bytes, at, length) => {
  const value = bytes.subarray(at, at + length);
  try {
    return UTF8.decode(value);
  } catch {
    return Uint8Array.from(value);
  }
};

const TEXT: ValueType = { encoding: ENCODING.bytes, read: readText };

const TYPES: ReadonlyMap<string, ValueType> = new Map<string, ValueType>([
  ["BOOLEAN", { encoding: ENCODING.bits, read: isSet }],
  ["INT32", { encoding: ENCODING.four, read: (bytes, at) => bytes.readInt32BE(at) }],
  ["INT64", { encoding: ENCODING.eight, read: (bytes, at) => whole(bytes.readBigInt64BE(at)) }],
  ["FLOAT", { encoding: ENCODING.four, read: (bytes, at) => finite(bytes.readFloatBE(at), shortestFloat) }],
  ["DOUBLE", { encoding: ENCODING.eight, read: (bytes, at) => finite(bytes.readDoubleBE(at)) }],
  ["TEXT", TEXT],
  ["STRING", TEXT],
  [
    "TIMESTAMP",
    { encoding: ENCODING.eight, read: (bytes, at, _, precision) => timeOf(bytes.readBigInt64BE(at), precision) },
  ],
  ["DATE", { encoding: ENCODING.four, read: (bytes, at) => dayOf(bytes.readInt32BE(at)) }],
  ["BLOB", { encoding: ENCODING.bytes, read: (bytes, at, length) => Uint8Array.from(bytes.subarray(at, at + length)) }],
]);

export function valueType(word: string): ValueType | undefined {
  return TYPES.get(word);
}
