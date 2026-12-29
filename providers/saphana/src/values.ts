/**
 * The cells of a row, read by the type code of their column. A cell that a JavaScript number would change is text: a
 * BIGINT past 2^53, every decimal with all its digits, and the dates and times as the server prints them.
 *
 * A type this module does not know ends the read, because its length is unknown too and every later cell would be
 * read from the wrong place.
 */
import { fromCesu } from "./cesu";
import type { ByteReader } from "./codec";
import { HanaError, MalformedError } from "./errors";

/** A large object whose bytes past the first are still on the server. */
export class LongValue {
  constructor(
    readonly locator: Buffer,
    /** Its length in UTF-16 units, for the types the server counts so. */
    readonly characters: number,
    readonly bytes: number,
    readonly first: Buffer,
    readonly whole: boolean,
  ) {}
}

export type Read = (reader: ByteReader) => unknown;

/** A type: its name as SQL spells it, how a cell is read, and what a declaration adds to the name. */
interface Type {
  readonly name: string;
  readonly read: Read;
  /** Whether a declaration states a length behind the name. */
  readonly sized?: true;
}

/** A large object's type: what its lengths count, and what its bytes are. */
export interface LongType {
  readonly counts: "characters" | "bytes";
  readonly holds: "text" | "binary";
}

const LONG_TYPES: ReadonlyMap<number, LongType> = new Map([
  [25, { counts: "bytes", holds: "text" }],
  [26, { counts: "characters", holds: "text" }],
  [27, { counts: "bytes", holds: "binary" }],
  [51, { counts: "characters", holds: "text" }],
  [53, { counts: "bytes", holds: "binary" }],
]);

export function longTypeOf(code: number): LongType | undefined {
  return LONG_TYPES.get(code);
}

/** Binary in the form Studio shows and exports it in: every byte as two hexadecimal digits behind `\x`. */
export function binaryText(bytes: Buffer): string {
  return String.raw`\x` + bytes.toString("hex");
}

/** A cell behind a byte that is 0 for NULL. */
const flagged =
  (read: Read): Read =>
  (reader) =>
    reader.u8() === 0 ? null : read(reader);

const field =
  (read: (bytes: Buffer) => unknown): Read =>
  (reader) => {
    const bytes = reader.field();
    return bytes === null ? null : read(bytes);
  };

function bigint(reader: ByteReader): number | string {
  const value = reader.i64();
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value.toString();
}

const ZERO = BigInt(0);
const ONE = BigInt(1);
const WORD_BITS = BigInt(32);

/** The number a little-endian run of bytes holds, with its sign in the last byte. */
function wide(bytes: Buffer): bigint {
  let value = ZERO;
  for (let at = bytes.length; at >= 4; at -= 4) value = (value << WORD_BITS) | BigInt(bytes.readUInt32LE(at - 4));
  return BigInt.asIntN(bytes.length * 8, value);
}

/** The sign of `value` and its digits. */
function digitsOf(value: bigint): readonly [string, string] {
  return value < ZERO ? ["-", (-value).toString()] : ["", value.toString()];
}

/** `digits` with the last `scale` of them behind a point. */
function pointed(digits: string, scale: number): string {
  if (scale === 0) return digits;
  const padded = digits.padStart(scale + 1, "0");
  return `${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
}

/** The most digits behind the point of a DECIMAL. */
const MAX_SCALE = 38;

/** A DECIMAL with a fixed point. @throws {MalformedError} For a scale none has, since each value is as long as it. */
const fixed =
  (width: number) =>
  (scale: number): Read => {
    if (scale < 0 || scale > MAX_SCALE) throw new MalformedError();
    return flagged((reader) => {
      const [sign, digits] = digitsOf(wide(reader.take(width)));
      return sign + pointed(digits, scale);
    });
  };

/** The bits of a DECIMAL with a floating point that all stand where it is NULL. */
const FLOATING_NULL = 0x70;
const EXPONENT_BIAS = 6_176;
const MANTISSA_BITS = BigInt(113);
const MANTISSA = (ONE << MANTISSA_BITS) - ONE;
const EXPONENT = BigInt(0x3fff);
const SIGN_BIT = BigInt(127);
/** How far from the point the first digit and the last one may stand before the server writes an exponent. */
const PLAIN_PLACES = 34;

/** `value` times ten to the `power`, as TO_VARCHAR writes it: far from 0 its text is as long as its digits. */
function floatingText(value: bigint, power: number): string {
  if (value === ZERO) return "0";
  const [sign, written] = digitsOf(value);
  const digits = written.replace(/0+$/, "");
  const last = power + written.length - digits.length;
  const first = last + digits.length - 1;
  if (last < -PLAIN_PLACES || first > PLAIN_PLACES) return `${sign}${pointed(digits, digits.length - 1)}e${first}`;
  return sign + (last < 0 ? pointed(digits, -last) : digits + "0".repeat(last));
}

/** A DECIMAL with a floating point: a sign, an exponent of 10 in 14 bits and a whole number in 113 bits. */
function floatingDecimal(reader: ByteReader): string | null {
  const bytes = reader.take(16);
  if (((bytes[15] as number) & FLOATING_NULL) === FLOATING_NULL) return null;
  const raw = BigInt.asUintN(128, wide(bytes));
  const mantissa = raw & MANTISSA;
  const exponent = Number((raw >> MANTISSA_BITS) & EXPONENT) - EXPONENT_BIAS;
  return floatingText(raw >> SIGN_BIT === ONE ? -mantissa : mantissa, exponent);
}

const FLOAT_NULL = Buffer.alloc(8, 0xff);

/** The shortest number that is the same 32 bits. */
function shortest(value: number): number {
  // Nine digits are enough for every number of 32 bits.
  for (let digits = 6; digits <= 9; digits++) {
    const short = Number(value.toPrecision(digits));
    if (Math.fround(short) === value) return short;
  }
  return value;
}

const float =
  (width: 4 | 8): Read =>
  (reader) => {
    const bytes = reader.take(width);
    if (bytes.equals(FLOAT_NULL.subarray(0, width))) return null;
    return width === 4 ? shortest(bytes.readFloatLE(0)) : bytes.readDoubleLE(0);
  };

const BOOLEANS: readonly unknown[] = [false, null, true];

function boolean(reader: ByteReader): unknown {
  const value = BOOLEANS[reader.u8()];
  if (value === undefined) throw new MalformedError();
  return value;
}

const two = (value: number): string => String(value).padStart(2, "0");

/** The Julian day before the first day the server counts, 0001-01-01. */
const DAY_ZERO = 1_721_423;
/** The Julian day the Gregorian calendar starts at, 1582-10-15; the server counts the days before it as Julian. */
const GREGORIAN_START = 2_299_161;
const DAY_SECONDS = 86_400;
const STEPS_PER_SECOND = BigInt(10_000_000);

/** The date of the day `count`, by the usual algorithm from a Julian day (Meeus, Astronomical Algorithms, chapter 7). */
export function dateText(count: number): string {
  const julian = count + DAY_ZERO;
  let shifted = julian;
  if (julian >= GREGORIAN_START) {
    const century = Math.floor((julian - 1_867_216.25) / 36_524.25);
    shifted = julian + 1 + century - Math.floor(century / 4);
  }
  const b = shifted + 1_524;
  const c = Math.floor((b - 122.1) / 365.25);
  const d = Math.floor(365.25 * c);
  const e = Math.floor((b - d) / 30.6001);
  const day = b - d - Math.floor(30.6001 * e);
  const month = e < 14 ? e - 1 : e - 13;
  const year = month > 2 ? c - 4_716 : c - 4_715;
  return `${String(year).padStart(4, "0")}-${two(month)}-${two(day)}`;
}

const clockText = (seconds: number): string =>
  `${two(Math.floor(seconds / 3_600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;

const momentText = (seconds: number): string =>
  `${dateText(Math.floor(seconds / DAY_SECONDS) + 1)} ${clockText(seconds % DAY_SECONDS)}`;

/**
 * A date or a time, counted from 1: `absent` stands for NULL, and 0 for the empty date the server also keeps, which is
 * shown as an empty text.
 */
const counted =
  (count: (reader: ByteReader) => bigint | number, absent: bigint, print: (value: bigint) => string): Read =>
  (reader) => {
    const value = BigInt(count(reader));
    if (value === absent) return null;
    if (value === ZERO) return "";
    if (value < ZERO || value > absent) throw new MalformedError();
    return print(value - ONE);
  };

const i32 = (reader: ByteReader): number => reader.i32();
const i64 = (reader: ByteReader): bigint => reader.i64();

const timestamp = counted(i64, BigInt("3155380704000000001"), (steps) => {
  const fraction = String(steps % STEPS_PER_SECOND).padStart(7, "0");
  return `${momentText(Number(steps / STEPS_PER_SECOND))}.${fraction}`;
});

/** An ALPHANUM's first byte says whether it is a number, which the server shows with zeros in front, and its width. */
function alphanumeric(bytes: Buffer): string {
  const [front = 0] = bytes;
  const text = fromCesu(bytes.subarray(1));
  return front >= 0x80 ? text.padStart(front & 0x7f, "0") : text;
}

function longValue(reader: ByteReader): LongValue | null {
  reader.skip(1);
  const options = reader.u8();
  if ((options & 1) !== 0) return null;
  reader.skip(2);
  const [characters, bytes] = [Number(reader.i64()), Number(reader.i64())];
  const locator = Buffer.from(reader.take(8));
  const first = reader.take(reader.i32());
  if (!Number.isSafeInteger(characters) || !Number.isSafeInteger(bytes) || characters < 0 || bytes < first.length) {
    throw new MalformedError();
  }
  return new LongValue(locator, characters, bytes, first, (options & 4) !== 0);
}

const text = field(fromCesu);
const binary = field(binaryText);
/** The scale the server states for a DECIMAL with a floating point. */
const FLOATING_SCALE = 32_767;

const TYPES: ReadonlyMap<number, Type> = new Map<number, Type>([
  [1, { name: "TINYINT", read: flagged((reader) => reader.u8()) }],
  [2, { name: "SMALLINT", read: flagged((reader) => reader.i16()) }],
  [3, { name: "INTEGER", read: flagged(i32) }],
  [4, { name: "BIGINT", read: flagged(bigint) }],
  [5, { name: "DECIMAL", read: floatingDecimal }],
  [6, { name: "REAL", read: float(4) }],
  [7, { name: "DOUBLE", read: float(8) }],
  [8, { name: "CHAR", read: text, sized: true }],
  [9, { name: "VARCHAR", read: text, sized: true }],
  [10, { name: "NCHAR", read: text, sized: true }],
  [11, { name: "NVARCHAR", read: text, sized: true }],
  [12, { name: "BINARY", read: binary, sized: true }],
  [13, { name: "VARBINARY", read: binary, sized: true }],
  [25, { name: "CLOB", read: longValue }],
  [26, { name: "NCLOB", read: longValue }],
  [27, { name: "BLOB", read: longValue }],
  [28, { name: "BOOLEAN", read: boolean }],
  [29, { name: "VARCHAR", read: text, sized: true }],
  [30, { name: "NVARCHAR", read: text, sized: true }],
  [51, { name: "TEXT", read: longValue }],
  [52, { name: "SHORTTEXT", read: text, sized: true }],
  [53, { name: "BINTEXT", read: longValue }],
  [55, { name: "ALPHANUM", read: field(alphanumeric), sized: true }],
  [61, { name: "TIMESTAMP", read: timestamp }],
  [62, { name: "SECONDDATE", read: counted(i64, BigInt(315_538_070_401), (seconds) => momentText(Number(seconds))) }],
  [63, { name: "DATE", read: counted(i32, BigInt(3_652_062), (days) => dateText(Number(days) + 1)) }],
  [64, { name: "TIME", read: counted(i32, BigInt(86_402), (seconds) => clockText(Number(seconds))) }],
  [74, { name: "ST_GEOMETRY", read: binary }],
  [75, { name: "ST_POINT", read: binary }],
]);

/** The DECIMAL types with a fixed point, by the bytes their numbers have. */
const FIXED_TYPES: ReadonlyMap<number, (scale: number) => Read> = new Map([
  [76, fixed(16)],
  [81, fixed(8)],
  [82, fixed(12)],
]);

/** A column of a result as the server describes it. */
export interface ColumnFacts {
  readonly name: string;
  readonly code: number;
  readonly length: number;
  readonly scale: number;
}

/** The type of a column as SQL declares it. */
export function typeName({ code, length, scale }: ColumnFacts): string {
  if (FIXED_TYPES.has(code)) return `DECIMAL(${length},${scale})`;
  const type = TYPES.get(code);
  if (type === undefined) return `type ${code}`;
  if (code === 5 && length === 16 && scale === FLOATING_SCALE) return "SMALLDECIMAL";
  return type.sized === undefined || length <= 0 ? type.name : `${type.name}(${length})`;
}

/** What reads the cells of a column. @throws {HanaError} For a type unknown here, with the name as `shown` says it. */
export function cellReader(column: ColumnFacts, shown: (name: string) => string): Read {
  const read = FIXED_TYPES.get(column.code)?.(column.scale) ?? TYPES.get(column.code)?.read;
  if (read !== undefined) return read;
  throw new HanaError(
    "query",
    `Column ${shown(column.name)} has a type this provider does not read (type ${column.code}). Cast it to NVARCHAR.`,
  );
}
