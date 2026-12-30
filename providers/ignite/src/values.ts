/**
 * The values of a result. Each stands behind a code of its type, since the head of a result names none, and its bytes
 * say where it ends. A value of a code this package does not know has no end that could be found, so nothing behind it
 * can be read.
 */
import type { Reader } from "./codec";
import { IgniteError, unreadable } from "./errors";
import { classHash } from "./names";

/** A date or a time as the server sends it: an instant, whose words depend on the zone of the node. */
export class Moment {
  constructor(
    readonly form: "DATE" | "TIME" | "TIMESTAMP",
    readonly ms: number,
    /** The nanoseconds within the millisecond. */
    readonly nanos: number,
  ) {}
}

/** A Java class, by the hash of its name. */
export class JavaClass {
  constructor(readonly hash: number) {}
}

export type Cell = null | number | string | boolean | Uint8Array | Moment | JavaClass;

export const NULL = 101;
export const CODE = Object.freeze({
  date: 11,
  objects: 23,
  collection: 24,
  map: 25,
  wrapped: 27,
  enum: 28,
  binaryEnum: 38,
  handle: 102,
  object: 103,
  java: 254,
});

/** The bytes of each element of an array that has no codes inside. */
const ELEMENT_BYTES: ReadonlyMap<number, number> = new Map([
  [13, 2],
  [14, 4],
  [15, 8],
  [16, 4],
  [17, 8],
  [18, 2],
  [19, 1],
]);
/** Arrays whose elements each stand behind a code. */
const CODED_ARRAYS: ReadonlySet<number> = new Set([20, 21, 22, 31, 34, 37]);

const DATE_CLASS = classHash("java.sql.Date");
const OBJECT_HEAD_BYTES = 24;
/** A decimal of more bytes or a longer scale is not written out: its digits would be far more than what was sent. */
const MAX_DECIMAL_BYTES = 1_024;
const MAX_SCALE = 1_000;

function unknownCode(code: number): IgniteError {
  return new IgniteError("query", `The result holds a value of type code ${code}, which this package does not know.`);
}

/** Passes over an object, whose head states its length. */
function passObject(reader: Reader): void {
  const start = reader.at - 1;
  reader.skip(11);
  const length = reader.i32();
  if (length < OBJECT_HEAD_BYTES) throw unreadable();
  reader.at = start;
  reader.skip(length);
}

/** Passes over the bytes behind `code` and answers how many values with codes of their own follow. */
function passOne(reader: Reader, code: number): number {
  switch (code) {
    case NULL:
      return 0;
    case 1:
    case 8:
      reader.skip(1);
      return 0;
    case 2:
    case 7:
      reader.skip(2);
      return 0;
    case 3:
    case 5:
    case CODE.handle:
      reader.skip(4);
      return 0;
    case 4:
    case 6:
    case CODE.date:
    case 36:
      reader.skip(8);
      return 0;
    case 33:
      reader.skip(12);
      return 0;
    case 10:
      reader.skip(16);
      return 0;
    case 9:
    case 12:
    case CODE.java:
      reader.sized();
      return 0;
    case 30:
      reader.skip(4);
      reader.sized();
      return 0;
    case CODE.enum:
    case CODE.binaryEnum:
      if (reader.i32() === 0) reader.words();
      reader.skip(4);
      return 0;
    case CODE.objects:
      if (reader.i32() === 0) reader.words();
      return reader.count(1);
    case CODE.collection:
    case CODE.map: {
      const count = reader.count(1);
      reader.skip(1);
      return code === CODE.map ? 2 * count : count;
    }
    case CODE.wrapped: {
      const { length } = reader.sized();
      const offset = reader.i32();
      if (offset < 0 || offset >= length) throw unreadable();
      return 0;
    }
    case CODE.object:
      passObject(reader);
      return 0;
    default: {
      const size = ELEMENT_BYTES.get(code);
      if (size !== undefined) reader.skip(reader.count(size) * size);
      else if (CODED_ARRAYS.has(code)) return reader.count(1);
      else throw unknownCode(code);
      return 0;
    }
  }
}

/** Passes over one value with all it holds and answers its code. */
export function passOver(reader: Reader): number {
  const first = reader.u8();
  for (let left = passOne(reader, first); left > 0; left -= 1) left += passOne(reader, reader.u8());
  return first;
}

/** A whole number as a number where it is one exactly, and as its digits otherwise. */
function whole(value: bigint): number | string {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : String(value);
}

/** The shortest number that is the same 32-bit float, so 0.1 stays 0.1. */
export function shortestFloat(value: number): number {
  for (let digits = 6; digits < 9; digits += 1) {
    const short = Number(value.toPrecision(digits));
    if (Math.fround(short) === value) return short;
  }
  return value;
}

/** A decimal with every digit: a scale, and a magnitude whose first bit is the sign. */
function decimal(reader: Reader): string {
  const scale = reader.i32();
  const bytes = reader.sized();
  if (bytes.length === 0) throw unreadable();
  if (bytes.length > MAX_DECIMAL_BYTES) return `<DECIMAL, ${bytes.length.toLocaleString("en-US")} bytes>`;
  const magnitude = Buffer.from(bytes);
  const sign = magnitude[0]! >= 0x80 ? "-" : "";
  magnitude[0]! &= 0x7f;
  const digits = String(BigInt(`0x${magnitude.toString("hex")}`));
  if (scale === 0) return `${sign}${digits}`;
  if (scale < 0 || scale > MAX_SCALE) return `${sign}${digits}E${scale < 0 ? "+" : ""}${-scale}`;
  const padded = digits.padStart(scale + 1, "0");
  return `${sign}${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
}

/** The name an enum's Java stream ends with: a text, whose length reaches exactly to the end. */
function enumName(bytes: Buffer): string | undefined {
  for (let at = bytes.length - 3; at >= Math.max(5, bytes.length - 203); at -= 1) {
    if (bytes[at] !== 0x74 || bytes.readUInt16BE(at + 1) !== bytes.length - at - 3) continue;
    const name = bytes.toString("latin1", at + 3);
    if (/^[A-Za-z_]\w*$/.test(name)) return name;
  }
  return undefined;
}

/** What the server writes in a form of Java's own: a date, a class, an enum, or something that is only counted. */
function javaValue(bytes: Buffer): Cell {
  if (bytes.length === 15 && bytes[0] === 0x66 && bytes.readInt32LE(1) === DATE_CLASS) {
    return new Moment("DATE", Number(bytes.readBigInt64LE(7)), 0);
  }
  if (bytes.length === 5 && bytes[0] === 0x1c) return new JavaClass(bytes.readInt32LE(1));
  const stream = bytes.length > 5 && bytes[0] === 0xfe && bytes.readUInt32BE(1) === 0xaced0005;
  const name = stream ? enumName(bytes) : undefined;
  return name ?? `<Java object, ${bytes.length.toLocaleString("en-US")} bytes>`;
}

/** Reads one value. */
export function readCell(reader: Reader): Cell {
  const start = reader.at;
  const code = reader.u8();
  switch (code) {
    case NULL:
      return null;
    case 1:
      return reader.i8();
    case 2:
      return reader.i16();
    case 3:
      return reader.i32();
    case 4:
      return whole(reader.i64());
    case 5:
      return shortestFloat(reader.f32());
    case 6:
      return reader.f64();
    case 7:
      return String.fromCharCode(reader.u16());
    case 8:
      return reader.flag();
    case 9:
      return reader.sized().toString("utf8");
    case 10:
      return reader.uuid();
    case CODE.date:
      return new Moment("DATE", Number(reader.i64()), 0);
    case 12:
      return Uint8Array.from(reader.sized());
    case 30:
      return decimal(reader);
    case 33:
      return new Moment("TIMESTAMP", Number(reader.i64()), reader.i32());
    case 36:
      return new Moment("TIME", Number(reader.i64()), 0);
    case CODE.java:
      return javaValue(reader.sized());
    case CODE.handle:
      reader.skip(4);
      return "<see above>";
    default:
      reader.at = start;
      passOver(reader);
      return `<${typeWord(code, null)}, ${(reader.at - start).toLocaleString("en-US")} bytes>`;
  }
}

const WORDS: ReadonlyMap<number, string> = new Map([
  [1, "TINYINT"],
  [2, "SMALLINT"],
  [3, "INT"],
  [4, "BIGINT"],
  [5, "REAL"],
  [6, "DOUBLE"],
  [7, "CHAR"],
  [8, "BOOLEAN"],
  [9, "VARCHAR"],
  [10, "UUID"],
  [12, "VARBINARY"],
  [30, "DECIMAL"],
  [CODE.objects, "ROW"],
  [CODE.collection, "COLLECTION"],
  [CODE.map, "MAP"],
  [CODE.enum, "ENUM"],
  [CODE.binaryEnum, "ENUM"],
]);

/** The type of a column whose first value is `cell` behind `code`; an object of a cache is of the type OTHER. */
export function typeWord(code: number, cell: Cell): string {
  if (cell instanceof Moment) return cell.form;
  if (ELEMENT_BYTES.has(code) || CODED_ARRAYS.has(code)) return "ARRAY";
  return WORDS.get(code) ?? "OTHER";
}
