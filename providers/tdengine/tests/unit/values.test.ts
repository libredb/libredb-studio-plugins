/** A cell of every type the server has, and the values that no simple reading keeps. */
import { describe, expect, test } from "bun:test";
import { readBlock } from "../../src/block";
import type { HeadColumn } from "../../src/session";
import { NOT_A_NUMBER, typeWord } from "../../src/values";
import { encodeBlock } from "../helpers/blocks";

/** What a value of `type` is read as. */
function read(type: number, value: unknown, more: Partial<HeadColumn> = {}): unknown {
  const column = { name: "c", type, precision: 0, scale: 0, ...more };
  return readBlock(encodeBlock([column], [[value]]), [column]).row(0)[0];
}

const big = (digits: string): bigint => BigInt(digits);

describe("numbers", () => {
  test.each([
    [2, -128],
    [3, -32_768],
    [4, -2_147_483_648],
    [5, Number.MIN_SAFE_INTEGER],
    [11, 255],
    [12, 65_535],
    [13, 4_294_967_295],
    [14, Number.MAX_SAFE_INTEGER],
  ])("a whole number of type %i keeps its sign and its size", (type, value) => {
    expect(read(type, value)).toBe(value);
  });

  test.each([
    [5, "9007199254740992"],
    [5, "-9223372036854775808"],
    [14, "18446744073709551615"],
  ])("of type %i, %s is past what a number holds and stays its digits", (type, digits) => {
    expect(read(type, big(digits))).toBe(digits);
  });

  test.each([0.1, 10.3, 3.4e38, -1.4e-45, 16_777_216, 0])("the 32-bit float %p is its shortest form", (value) => {
    const shown = read(6, value) as number;
    expect(Math.fround(shown)).toBe(Math.fround(value));
    expect(String(shown).length).toBeLessThanOrEqual(Math.max(String(value).length, 11));
  });

  test("a float that is no number is told apart from null", () => {
    for (const type of [6, 7]) {
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(read(type, value)).toBe(NOT_A_NUMBER);
      }
      expect(read(type, null)).toBeNull();
    }
    expect(read(7, 1.7976931348623157e308)).toBe(1.7976931348623157e308);
  });

  test.each([
    [17, "12345678901234567890123456780123456789", 10, "1234567890123456789012345678.0123456789"],
    [17, "-1", 38, `-0.${"0".repeat(37)}1`],
    [17, "-18446744073709551617", 0, "-18446744073709551617"],
    [21, "-5", 2, "-0.05"],
    [21, "110", 2, "1.10"],
    [21, "0", 3, "0.000"],
  ])("a decimal of type %i keeps every digit: %s", (type, digits, scale, shown) => {
    expect(read(type, big(digits), { scale, precision: 38 })).toBe(shown);
  });

  test("a truth is one", () => {
    expect([read(1, true), read(1, false), read(1, null)]).toEqual([true, false, null]);
  });
});

describe("times", () => {
  test.each([
    [0, "1704067200123", "2024-01-01T00:00:00.123Z"],
    [1, "1704067200123456", "2024-01-01T00:00:00.123456Z"],
    [2, "1704067200123456789", "2024-01-01T00:00:00.123456789Z"],
    [2, "-1", "1969-12-31T23:59:59.999999999Z"],
    [0, "-62135596800000", "0001-01-01T00:00:00.000Z"],
    // Outside the years of four digits, and in a precision that is none.
    [0, "253402300800000", "253402300800000"],
    [0, "-62135596800001", "-62135596800001"],
    [0, "9223372036854775807", "9223372036854775807"],
    [9, "5", "5"],
  ])("in precision %i, %s is %s", (precision, value, shown) => {
    expect(read(9, big(value), { precision })).toBe(shown);
  });
});

describe("texts and bytes", () => {
  test("a text keeps every character", () => {
    for (const type of [8, 10, 15]) {
      for (const text of ["", 'a"b\\c', "日本 é 𝄞", "\ufeffx", "a\0b"]) expect(read(type, text)).toBe(text);
    }
  });

  test("a text that is none is shown as its bytes", () => {
    expect(read(8, Uint8Array.of(0xff, 0x61))).toEqual(Uint8Array.of(0xff, 0x61));
    expect(read(10, "")).toBe("");
    const column = { name: "c", type: 10, precision: 0, scale: 0 };
    const block = encodeBlock([column], [["a"]]);
    block.writeUInt32LE(0x110000, block.length - 5);
    expect(readBlock(block, [column]).row(0)[0]).toEqual(Uint8Array.of(0, 0, 0x11, 0));
  });

  test("bytes are a copy of the message's own", () => {
    for (const type of [16, 18, 19, 20])
      expect(read(type, Uint8Array.of(0, 255, 16))).toEqual(Uint8Array.of(0, 255, 16));
  });
});

test("a type is called what the server calls it, and one that is not known has no name", () => {
  const word = (type: number, precision = 0, scale = 0) => typeWord({ name: "c", type, precision, scale });
  expect([1, 4, 8, 9, 14, 16, 18, 19, 20].map((type) => word(type))).toEqual([
    "BOOL",
    "INT",
    "VARCHAR",
    "TIMESTAMP",
    "BIGINT UNSIGNED",
    "VARBINARY",
    "BLOB",
    "MEDIUMBLOB",
    "GEOMETRY",
  ]);
  expect([word(17, 38, 10), word(21, 10, 2)]).toEqual(["DECIMAL(38,10)", "DECIMAL(10,2)"]);
  expect([word(0), word(99)]).toEqual([undefined, undefined]);
});
