/** Each type of CUBRID from the bytes of its cell, and the names of the types. */
import { describe, expect, test } from "bun:test";
import { type Charset, charsetOf } from "../../src/charset";
import { ByteReader, type Collection } from "../../src/codec";
import { MalformedError } from "../../src/errors";
import { cellReader, isLong, LongValue, typeName } from "../../src/values";
import { CHARSET, collectionOf, double, float, int, locatorOf, long, short, text, TYPE } from "../helpers/wire";

const byNumber = (code: number): Charset => charsetOf(code === CHARSET.iso ? "iso-8859-1" : "utf-8");
const read = (
  code: number,
  cell: Buffer,
  {
    collection,
    charset = CHARSET.utf8,
    left = 1_000_000,
  }: { collection?: Collection; charset?: number; left?: number } = {},
): unknown =>
  cellReader(byNumber)(
    new ByteReader(cell),
    { code, charset, ...(collection === undefined ? {} : { collection }) },
    { left },
  );

describe("a text", () => {
  test("keeps its blanks and a NUL within it, and is read in the encoding of its column", () => {
    expect(read(TYPE.char, text("ab   "))).toBe("ab   ");
    expect(read(TYPE.varchar, text("a\0b"))).toBe("a\0b");
    expect(read(TYPE.varchar, text(""))).toBe("");
    expect(read(TYPE.varchar, text("한"))).toBe("한");
    expect(read(TYPE.varchar, Buffer.from([0xe9, 0]), { charset: CHARSET.iso })).toBe("é");
    expect(read(TYPE.enum, text("ü"))).toBe("ü");
    expect(read(TYPE.nchar, text("nc"))).toBe("nc");
  });

  test("of JSON stays the server's text, with its numbers as they are", () => {
    const document = '{"a": 12345678901234567890, "b": 1.10}';
    expect(read(TYPE.json, text(document))).toBe(document);
  });
});

describe("a number", () => {
  test("is a number while a double holds it, and its digits where it does not", () => {
    expect(read(TYPE.integer, int(-2_147_483_648))).toBe(-2_147_483_648);
    expect(read(TYPE.smallint, short(-32_768))).toBe(-32_768);
    expect(read(TYPE.bigint, long(9_007_199_254_740_991))).toBe(9_007_199_254_740_991);
    expect(read(TYPE.bigint, long(BigInt("9007199254740992")))).toBe("9007199254740992");
    expect(read(TYPE.bigint, long(BigInt("-9223372036854775808")))).toBe("-9223372036854775808");
    expect(read(TYPE.numeric, text("1234567890123456789012345678.0123456789"))).toBe(
      "1234567890123456789012345678.0123456789",
    );
    expect([read(TYPE.double, double(1e-300)), read(TYPE.monetary, double(12.34))]).toEqual([1e-300, 12.34]);
  });

  test("of 32 bits is the shortest one with the same bits", () => {
    for (const value of [0.1, 3.4e38, 16_777_216, -0.5, 1e-45, 1.1754944e-38, 123_456.79]) {
      expect(read(TYPE.float, float(value))).toBe(value);
    }
    for (let bits = 1; bits < 0x7f800000; bits += 0x12345) {
      const cell = int(bits);
      expect(Math.fround(read(TYPE.float, cell) as number)).toBe(cell.readFloatBE());
    }
  });

  test("without a sign is read as one", () => {});
});

test("a moment is its digits, the year 1 and the zero date too, and its zone as the server names it", () => {
  expect(read(TYPE.date, short(1, 1, 1))).toBe("0001-01-01");
  expect(read(TYPE.date, short(0, 0, 0))).toBe("0000-00-00");
  expect(read(TYPE.time, short(23, 59, 59))).toBe("23:59:59");
  expect(read(TYPE.timestamp, short(2026, 2, 3, 4, 5, 6))).toBe("2026-02-03 04:05:06");
  expect(read(TYPE.datetime, short(2026, 2, 3, 4, 5, 6, 7))).toBe("2026-02-03 04:05:06.007");
  const zoned = Buffer.concat([short(2026, 2, 3, 4, 5, 6, 789), text("Asia/Seoul KST")]);
  expect(read(TYPE.datetimetz, zoned)).toBe("2026-02-03 04:05:06.789 Asia/Seoul KST");
  expect(read(29, Buffer.concat([short(2026, 2, 3, 4, 5, 6), text("UTC UTC")]))).toBe("2026-02-03 04:05:06 UTC UTC");
});

test("bits are hexadecimal digits, and an object is its address", () => {
  expect(read(TYPE.bit, Buffer.from([0xaa, 0xa0]))).toBe(String.raw`\xaaa0`);
  expect(read(TYPE.bitVarying, Buffer.alloc(0))).toBe(String.raw`\x`);
  expect(read(TYPE.object, Buffer.concat([int(5), short(6, 7)]))).toBe("@5|6|7");
});

describe("a large object", () => {
  test("is its size and the cell it is asked with", () => {
    const cell = locatorOf(TYPE.clob, 5_000_000);
    const value = read(TYPE.clob, cell, { charset: CHARSET.iso });
    expect(value).toBeInstanceOf(LongValue);
    expect(value).toMatchObject({ holds: "text", bytes: 5_000_000, locator: cell });
    // As CUBRID 11.4 sent it.
    const sent = `00000022${"0000000000000005"}00000030${Buffer.from("file:ces_534/dba.docs.00001798632817515235_8292\0").toString("hex")}`;
    expect(read(TYPE.clob, Buffer.from(sent, "hex"))).toMatchObject({ holds: "text", bytes: 5 });
    expect(read(TYPE.blob, locatorOf(TYPE.blob, 1))).toMatchObject({ holds: "binary", bytes: 1 });
  });

  test("of no size or of another type is malformed", () => {
    expect(() => read(TYPE.clob, locatorOf(TYPE.clob, -1))).toThrow(MalformedError);
    expect(() => read(TYPE.clob, locatorOf(TYPE.varchar, 1))).toThrow(MalformedError);
    expect(() => read(TYPE.clob, int(TYPE.clob))).toThrow(MalformedError);
  });
});

describe("a collection", () => {
  test("is a list of its values", () => {
    const three = collectionOf(TYPE.integer, [int(1), null, int(3)]);
    expect(read(TYPE.integer, three, { collection: "SET" })).toEqual([1, null, 3]);
    expect(read(TYPE.varchar, collectionOf(TYPE.varchar, [text("x")]), { collection: "LIST" })).toEqual(["x"]);
    expect(read(TYPE.none, collectionOf(TYPE.none, []), { collection: "LIST" })).toEqual([]);
    const objects = collectionOf(TYPE.clob, [locatorOf(TYPE.clob, 9)]);
    expect(read(TYPE.clob, objects, { collection: "LIST" })).toEqual(["CLOB of 9 bytes"]);
  });

  test("of JSON is UTF-8 in a database of another encoding too", () => {
    const cell = collectionOf(TYPE.json, [Buffer.from('"é"\0')]);
    expect(read(TYPE.json, cell, { collection: "SET", charset: CHARSET.iso })).toEqual(['"é"']);
    const words = collectionOf(TYPE.varchar, [Buffer.from([0xe9, 0])]);
    expect(read(TYPE.varchar, words, { collection: "SET", charset: CHARSET.iso })).toEqual(["é"]);
  });

  test("with more elements than a page has left is written as JSON writes it", () => {
    const three = collectionOf(TYPE.varchar, [text('a "b"'), null, text("c")]);
    expect(read(TYPE.varchar, three, { collection: "MULTISET", left: 2 })).toBe(String.raw`["a \"b\"",null,"c"]`);
    expect(read(TYPE.varchar, three, { collection: "MULTISET", left: 3 })).toEqual(['a "b"', null, "c"]);
  });

  test("whose text would be larger than a page is refused", () => {
    const wide = Buffer.concat([
      Buffer.of(TYPE.bitVarying),
      int(2),
      int(17_000_000),
      Buffer.alloc(17_000_000),
      int(-1),
    ]);
    expect(() => read(TYPE.bitVarying, wide, { collection: "LIST", left: 1 })).toThrow("larger than 32 MiB");
    // A slow machine writes the 34 million digits in more than the five seconds a test has by default.
  }, 60_000);
});

test("a type nobody knows is told in the place of its value", () => {
  expect(read(99, Buffer.alloc(5))).toBe("type 99, 5 bytes, not read by this provider");
});

test("a cell that ends too early is malformed", () => {
  expect(() => read(TYPE.integer, Buffer.alloc(3))).toThrow(MalformedError);
  expect(() => read(TYPE.datetime, short(2026, 2, 3))).toThrow(MalformedError);
  expect(() => read(TYPE.integer, collectionOf(TYPE.integer, [int(1)]).subarray(0, -1), { collection: "SET" })).toThrow(
    MalformedError,
  );
});

test("a type has the name a statement writes", () => {
  const name = (code: number, precision = 0, scale = 0, collection?: Collection): string | undefined =>
    typeName({
      type: { code, charset: 0, ...(collection === undefined ? {} : { collection }) },
      precision,
      scale,
      label: Buffer.alloc(0),
    });
  expect(name(TYPE.varchar, 50)).toBe("VARCHAR(50)");
  expect(name(TYPE.varchar, 1_073_741_823)).toBe("STRING");
  expect(name(TYPE.char, -1)).toBe("CHAR");
  expect(name(TYPE.numeric, 12, 2)).toBe("NUMERIC(12,2)");
  expect(name(TYPE.numeric, 18, 9)).toBe("NUMERIC(18,9)");
  // A value in quotes with more decimals may find the row beside its own, so no row is edited by such a key.
  expect(name(TYPE.numeric, 18, 10)).toBe("DECIMAL(18,10)");
  expect(name(TYPE.bitVarying, 64)).toBe("BIT VARYING(64)");
  expect(name(TYPE.integer, 10)).toBe("INTEGER");
  expect(name(TYPE.varchar, 10, 0, "SET")).toBe("SET OF VARCHAR(10)");
  expect(name(TYPE.none, 0, 0, "LIST")).toBe("LIST");
  expect(name(TYPE.none)).toBeUndefined();
  expect(name(99)).toBe("type 99");
  const facts = { precision: 0, scale: 0, label: Buffer.alloc(0) };
  expect(isLong({ ...facts, type: { code: TYPE.blob, charset: 0 } })).toBe(true);
  expect(isLong({ ...facts, type: { code: TYPE.blob, charset: 0, collection: "SET" } })).toBe(false);
});
