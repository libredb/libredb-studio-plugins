/**
 * The values of CUBRID's types, from the bytes of a cell, and the names of the types as a statement writes them.
 *
 * A number a double cannot hold comes as its decimal text, and a type this package does not know as a sentence of its
 * own in the place of the value: each cell states its length, so the cells behind it are read all the same.
 */
import { textInPieces } from "@libredb/provider-sdk/calls";
import { binaryText } from "@libredb/provider-sdk/sql";
import type { Charset } from "./charset";
import {
  type ByteReader,
  type Collection,
  type ColumnFacts,
  type Elements,
  type ReadCell,
  type ValueType,
  withoutNul,
} from "./codec";
import { answerTooLarge, MalformedError } from "./errors";

/** The precision the server states for a text without a bound. */
const UNBOUNDED = 1_073_741_823;

/** A value of a BLOB or a CLOB, which is read by itself. */
export class LongValue {
  constructor(
    readonly holds: "text" | "binary",
    readonly bytes: number,
    /** The cell as it came, which is what a read of the value is asked with. */
    readonly locator: Buffer,
    readonly charset: Charset,
  ) {}
}

/** Reads a value of one type from its cell. */
type Read = (cell: ByteReader, charset: Charset) => unknown;

const pad = (value: number, digits = 2): string => String(value).padStart(digits, "0");

const text: Read = (cell, charset) => charset.decode(withoutNul(cell.take(cell.left)));
const ascii: Read = (cell) => withoutNul(cell.take(cell.left)).toString("latin1");
const date = (cell: ByteReader): string => `${pad(cell.i16(), 4)}-${pad(cell.i16())}-${pad(cell.i16())}`;
const time = (cell: ByteReader): string => `${pad(cell.i16())}:${pad(cell.i16())}:${pad(cell.i16())}`;
const seconds = (cell: ByteReader): string => `${date(cell)} ${time(cell)}`;
const milliseconds = (cell: ByteReader): string => `${seconds(cell)}.${pad(cell.i16(), 3)}`;
const zoned =
  (read: (cell: ByteReader) => string): Read =>
  (cell, charset) =>
    `${read(cell)} ${String(ascii(cell, charset))}`;

function wholeNumber(value: bigint): number | string {
  const near = Number(value);
  return Number.isSafeInteger(near) ? near : value.toString();
}

const SMALLEST_FULL_FLOAT = 2 ** -126;

/** The number with the fewest digits that has the same 32 bits. */
function shortest(value: number): number {
  // Every number of six digits comes back from 32 bits, but for the smallest, which have fewer bits.
  for (let digits = Math.abs(value) < SMALLEST_FULL_FLOAT ? 1 : 6; digits < 9; digits++) {
    const near = Number(value.toPrecision(digits));
    if (Math.fround(near) === value) return near;
  }
  return Number(value.toPrecision(9));
}

const BLOB = 23;
const CLOB = 24;
const JSON_VALUE = 34;
/** The number the protocol gives UTF-8. */
const UTF_8_NUMBER = 5;
/** The numbers a value of these types carries in itself. */
const BLOB_VALUE = 33;
const CLOB_VALUE = 34;

const longValue: Read = (cell, charset) => {
  const locator = Buffer.from(cell.take(cell.left));
  if (locator.length < 12) throw new MalformedError();
  const [code, bytes] = [locator.readInt32BE(), Number(locator.readBigInt64BE(4))];
  if ((code !== BLOB_VALUE && code !== CLOB_VALUE) || !Number.isSafeInteger(bytes) || bytes < 0)
    throw new MalformedError();
  return new LongValue(code === BLOB_VALUE ? "binary" : "text", bytes, locator, charset);
};

interface TypeFacts {
  readonly name: string;
  readonly read: Read;
  /** What stands in parentheses behind the name. */
  readonly sized?: "length" | "decimal";
}

/** The types by the number the protocol gives them. */
const TYPES: Readonly<Record<number, TypeFacts>> = Object.freeze({
  1: { name: "CHAR", read: text, sized: "length" },
  2: { name: "VARCHAR", read: text, sized: "length" },
  3: { name: "NCHAR", read: text, sized: "length" },
  4: { name: "NCHAR VARYING", read: text, sized: "length" },
  5: { name: "BIT", read: (cell) => binaryText(cell.take(cell.left)), sized: "length" },
  6: { name: "BIT VARYING", read: (cell) => binaryText(cell.take(cell.left)), sized: "length" },
  7: { name: "NUMERIC", read: ascii, sized: "decimal" },
  8: { name: "INTEGER", read: (cell) => cell.i32() },
  9: { name: "SMALLINT", read: (cell) => cell.i16() },
  10: { name: "MONETARY", read: (cell) => cell.take(8).readDoubleBE() },
  11: { name: "FLOAT", read: (cell) => shortest(cell.take(4).readFloatBE()) },
  12: { name: "DOUBLE", read: (cell) => cell.take(8).readDoubleBE() },
  13: { name: "DATE", read: date },
  14: { name: "TIME", read: time },
  15: { name: "TIMESTAMP", read: seconds },
  19: { name: "OBJECT", read: (cell) => `@${cell.i32()}|${cell.i16()}|${cell.i16()}` },
  21: { name: "BIGINT", read: (cell) => wholeNumber(cell.take(8).readBigInt64BE()) },
  22: { name: "DATETIME", read: milliseconds },
  [BLOB]: { name: "BLOB", read: longValue },
  [CLOB]: { name: "CLOB", read: longValue },
  25: { name: "ENUM", read: text },
  29: { name: "TIMESTAMPTZ", read: zoned(seconds) },
  30: { name: "TIMESTAMPLTZ", read: zoned(seconds) },
  31: { name: "DATETIMETZ", read: zoned(milliseconds) },
  32: { name: "DATETIMELTZ", read: zoned(milliseconds) },
  [JSON_VALUE]: { name: "JSON", read: text },
});

/** Whether a column has values that are read by themselves. */
export function isLong({ type }: ColumnFacts): boolean {
  return type.collection === undefined && (type.code === BLOB || type.code === CLOB);
}

/** What reads a type, or says of one this package does not know what stands there. */
const readerOf = (code: number): Read =>
  TYPES[code]?.read ?? ((cell) => `type ${code}, ${cell.left} bytes, not read by this provider`);

/** Reads cells, a text in the encoding `charsetOf` answers for the number its type carries. */
export function cellReader(charsetOf: (code: number) => Charset): ReadCell<unknown> {
  return (cell, type, elements) => {
    const charset = charsetOf(type.charset);
    const { collection, code } = type;
    if (collection === undefined) return readerOf(code)(cell, charset);
    const element = cell.u8();
    // A collection states the encoding of the database, and JSON is UTF-8 in every one.
    return readCollection(cell, element, element === JSON_VALUE ? charsetOf(UTF_8_NUMBER) : charset, elements);
  };
}

function readCollection(cell: ByteReader, code: number, charset: Charset, elements: Elements): unknown {
  const read = readerOf(code);
  const count = cell.count(4, Number.MAX_SAFE_INTEGER);
  const next = (): unknown => {
    const length = cell.i32();
    const value = length === -1 ? null : read(cell.within(length), charset);
    // A large object is read by itself where it is a value of its own alone, so here its size stands for it.
    return value instanceof LongValue ? `${value.holds === "text" ? "CLOB" : "BLOB"} of ${value.bytes} bytes` : value;
  };
  if (count > elements.left) {
    // So many values take many times their text.
    const written = textInPieces();
    for (let index = 0; index < count && !written.isTooLong; index++) {
      written.add(`${index === 0 ? "[" : ","}${JSON.stringify(next())}`);
    }
    if (written.isTooLong) throw answerTooLarge();
    written.add("]");
    return written.toString();
  }
  elements.left -= count;
  return Array.from({ length: count }, next);
}

/** The most decimals of a number in quotes that the server keeps where it compares it with a NUMERIC. */
const COMPARED_DECIMALS = 9;

/**
 * The name of an exact number's type. DECIMAL is the server's other word for NUMERIC, and stands for those whose value
 * in quotes may find the row beside its own: the manifest names it as a type no row is edited by.
 */
export const decimalName = (precision: number, scale: number): string =>
  `${scale > COMPARED_DECIMALS ? "DECIMAL" : "NUMERIC"}(${precision},${scale})`;

/** The type of a column as a statement writes it, or undefined where it is known with each value alone. */
export function typeName({ type, precision, scale }: ColumnFacts): string | undefined {
  const { code, collection } = type;
  if (code === 0) return collection;
  const name = nameOf(type, precision, scale);
  return collection === undefined ? name : `${collection} OF ${name}`;
}

function nameOf({ code }: ValueType, precision: number, scale: number): string {
  const facts = TYPES[code];
  if (facts === undefined) return `type ${code}`;
  const { name, sized } = facts;
  if (name === "VARCHAR" && precision === UNBOUNDED) return "STRING";
  if (sized === "decimal") return decimalName(precision, scale);
  return sized === "length" && precision > 0 && precision !== UNBOUNDED ? `${name}(${precision})` : name;
}
