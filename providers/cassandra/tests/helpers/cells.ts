/**
 * The bytes of cells as a node writes them, of every type and nested at will, written here from the protocol and not by
 * the driver's encoder, which would write no value that ends early, no null in a tuple and no text that is no UTF-8.
 */
// @ts-expect-error -- a file of the driver's own, which it declares no types for.
import DriverEncoder from "cassandra-driver/lib/encoder";
import type { CassandraColumnType } from "../../src/driver-transport";
import type { CellDecoder } from "../../src/sent-rows";
import { int } from "./fake-peer";

/** The decoder of a connection that speaks the protocol's `version`. */
export const encoderOf = (version = 4): CellDecoder =>
  new (DriverEncoder as new (version: number, options: object) => CellDecoder)(version, {});

export const sized = (content: Buffer | null): Buffer =>
  content === null ? int(-1) : Buffer.concat([int(content.length), content]);

/** `item`, with its length before it, `count` times. */
export function repeated(item: Buffer, count: number): Buffer {
  const one = sized(item);
  return Buffer.alloc(one.length * count, one);
}

/** A list or a set of `items`. */
export const listOf = (items: readonly Buffer[]): Buffer => Buffer.concat([int(items.length), ...items.map(sized)]);

/** A map of `entries`, of which one of null has the length -1. */
export const mapOf = (entries: readonly (readonly [Buffer, Buffer | null])[]): Buffer =>
  Buffer.concat([int(entries.length), ...entries.flat().map(sized)]);

const MARSHAL = "org.apache.cassandra.db.marshal";
/** The types as the driver reads them from a result, by names of this file's. */
export const T = {
  ascii: { code: 0x01 },
  bigint: { code: 0x02 },
  blob: { code: 0x03 },
  boolean: { code: 0x04 },
  counter: { code: 0x05 },
  decimal: { code: 0x06 },
  double: { code: 0x07 },
  float: { code: 0x08 },
  int: { code: 0x09 },
  timestamp: { code: 0x0b },
  uuid: { code: 0x0c },
  varchar: { code: 0x0d },
  varint: { code: 0x0e },
  timeuuid: { code: 0x0f },
  inet: { code: 0x10 },
  date: { code: 0x11 },
  time: { code: 0x12 },
  smallint: { code: 0x13 },
  tinyint: { code: 0x14 },
  duration: { code: 0x00, info: `${MARSHAL}.DurationType` },
  unknown: { code: 0x00, info: `${MARSHAL}.SomethingNew` },
} as const satisfies Record<string, CassandraColumnType>;

export const list = (item: CassandraColumnType) => ({ code: 0x20, info: item });
export const map = (key: CassandraColumnType, value: CassandraColumnType) => ({ code: 0x21, info: [key, value] });
export const set = (item: CassandraColumnType) => ({ code: 0x22, info: item });
export const tuple = (...items: CassandraColumnType[]) => ({ code: 0x31, info: items });
export const udt = (fields: Record<string, CassandraColumnType>) => ({
  code: 0x30,
  info: { keyspace: "app", name: "u", fields: Object.entries(fields).map(([name, type]) => ({ name, type })) },
});
/** A vector of the class `item`, such as `FloatType`. */
export const vector = (item: string, length: number) => ({
  code: 0x00,
  info: `${MARSHAL}.VectorType(${item.replace(/\b(?=[A-Z])/g, `${MARSHAL}.`)} , ${length})`,
});

/** A number below `limit`, the same ones in each run. */
export type Draw = (limit: number) => number;
export function drawsFrom(seed: number): Draw {
  let state = seed;
  return (limit) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9;
    return ((state ^ (state >>> 13)) >>> 0) % limit;
  };
}

/** `__proto__` is none of them: the driver makes a map's value under it the prototype of the map. */
const TEXTS = [
  "",
  '"',
  "\\",
  "\u0000\u001f\n\t",
  "\u011f\u4e16\u{1f600}",
  "\u2028",
  "7",
  "300",
  "-1",
  "01",
  "constructor",
  "4294967294",
  "4294967295",
  "a",
  "b",
];
const DOUBLES = [0, -0, 1.5, -2.5e-7, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e21];

/** The bytes of a value of the scalar `code`. */
function scalar(code: number, draw: Draw): Buffer {
  const any = (length: number): Buffer => Buffer.from(Array.from({ length }, () => draw(256)));
  switch (code) {
    case T.varchar.code:
      // Now and then bytes that are no UTF-8.
      return draw(8) === 0 ? any(3) : Buffer.from(TEXTS[draw(TEXTS.length)]!);
    case T.ascii.code:
      return Buffer.from(["", "7", "k", 'a"b'][draw(4)]!);
    case T.blob.code:
      return any(draw(6));
    case T.boolean.code:
      return Buffer.from([draw(2)]);
    case T.tinyint.code:
      return any(1);
    case T.smallint.code:
      return any(2);
    case T.int.code:
      return draw(2) === 0 ? int(draw(400) - 50) : any(4);
    case T.float.code: {
      const bytes = Buffer.alloc(4);
      bytes.writeFloatBE(DOUBLES[draw(DOUBLES.length)]!);
      return bytes;
    }
    case T.double.code: {
      const bytes = Buffer.alloc(8);
      bytes.writeDoubleBE(DOUBLES[draw(DOUBLES.length)]!);
      return bytes;
    }
    case T.timestamp.code: {
      // A few within one second, whose keys in a map have one name, and one that is no date.
      const bytes = Buffer.alloc(8);
      bytes.writeInt32BE(draw(10) === 0 ? 2 ** 30 : 400);
      bytes.writeInt32BE(draw(3000), 4);
      return bytes;
    }
    case T.date.code:
      return Buffer.concat([Buffer.from([0x80, 0]), any(2)]);
    case T.time.code:
      return Buffer.concat([Buffer.from([0, 0, draw(40)]), any(5)]);
    case T.decimal.code:
      return Buffer.concat([int(draw(12)), any(1 + draw(12))]);
    case T.varint.code:
      return any(1 + draw(12));
    case T.inet.code:
      return any(draw(2) === 0 ? 4 : 16);
    case T.uuid.code:
    case T.timeuuid.code:
      return any(16);
    default:
      return any(8);
  }
}

/**
 * The bytes of a value of `type`, with now and then a null (null), an empty one or one that ends early in it, unless it
 * is `whole`, as a map's key is: the driver makes no name of a tuple with a null.
 */
export function cellOf(type: CassandraColumnType, draw: Draw, whole = false): Buffer | null {
  const inside = (of: CassandraColumnType): Buffer | null => {
    if (!whole && draw(12) === 0) return draw(2) === 0 ? null : Buffer.alloc(0);
    return cellOf(of, draw, whole);
  };
  const present = (of: CassandraColumnType): Buffer => inside(of) ?? Buffer.alloc(0);
  switch (type.code) {
    case 0x20:
    case 0x22:
      return listOf(Array.from({ length: draw(5) }, () => present(type.info as CassandraColumnType)));
    case 0x21: {
      const [key, value] = type.info as [CassandraColumnType, CassandraColumnType];
      return mapOf(Array.from({ length: draw(7) }, () => [cellOf(key, draw, true)!, inside(value)] as const));
    }
    case 0x30:
    case 0x31: {
      const items =
        type.code === 0x31
          ? (type.info as CassandraColumnType[])
          : (type.info as { fields: { type: CassandraColumnType }[] }).fields.map((field) => field.type);
      const sent = !whole && draw(4) === 0 ? draw(items.length) : items.length;
      return Buffer.concat(items.slice(0, sent).map((item) => sized(inside(item))));
    }
    case 0x00:
      // 6 months, 3 days and 2 nanoseconds, each a signed vint.
      if (type.info === T.duration.info) return Buffer.from([12, 6, 4]);
  }
  return scalar(type.code, draw);
}
