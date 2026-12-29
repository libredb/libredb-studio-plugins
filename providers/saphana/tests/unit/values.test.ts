/** Every type's cells and its NULL, from bytes as SAP HANA 2.0 answered them, and the name each type is shown with. */
import { describe, expect, test } from "bun:test";
import { ByteReader } from "../../src/codec";
import { HanaError, MalformedError } from "../../src/errors";
import { binaryText, cellReader, dateText, LongValue, typeName } from "../../src/values";
import { long, sized } from "../helpers/wire";

const read = (code: number, bytes: Buffer, scale = 0): unknown => {
  const reader = new ByteReader(bytes);
  const value = cellReader({ name: "A", code, length: 10, scale }, String)(reader);
  expect(reader.left).toBe(0);
  return value;
};
const flagged = (bytes: Buffer): Buffer => Buffer.concat([Buffer.of(1), bytes]);

/** `value` in `width` bytes, the lowest first. */
function wide(value: bigint, width: number): Buffer {
  const hex = BigInt.asUintN(width * 8, value)
    .toString(16)
    .padStart(width * 2, "0");
  return Buffer.from(hex, "hex").reverse();
}

const floating = (mantissa: bigint, exponent: number, negative = false): Buffer =>
  wide((BigInt(negative ? 1 : 0) << BigInt(127)) | (BigInt(exponent + 6_176) << BigInt(113)) | mantissa, 16);

describe("numbers", () => {
  test("up to 2^53 - 1 are numbers, and past it their digits", () => {
    expect([read(1, Buffer.of(1, 255)), read(2, Buffer.of(1, 0xff, 0xff)), read(3, Buffer.of(1, 5, 0, 0, 0))]).toEqual([
      255, -1, 5,
    ]);
    expect(read(4, flagged(long(Number.MAX_SAFE_INTEGER)))).toBe(Number.MAX_SAFE_INTEGER);
    expect(read(4, flagged(long(BigInt("9223372036854775807"))))).toBe("9223372036854775807");
    expect(read(4, flagged(long(BigInt("-9223372036854775808"))))).toBe("-9223372036854775808");
    for (const code of [1, 2, 3, 4, 76, 81, 82]) expect([code, read(code, Buffer.of(0))]).toEqual([code, null]);
  });

  test("with a fixed point keep every digit of their scale", () => {
    const digits = BigInt("99999999999999999999999999999999999999");
    expect(read(76, flagged(wide(digits, 16)), 10)).toBe("9999999999999999999999999999.9999999999");
    expect(read(76, flagged(wide(-digits, 16)), 38)).toBe(`-0.${"9".repeat(38)}`);
    expect(read(81, flagged(wide(BigInt(-5), 8)), 2)).toBe("-0.05");
    expect(read(82, flagged(wide(BigInt(150), 12)), 2)).toBe("1.50");
    expect(read(81, flagged(wide(BigInt(0), 8)), 0)).toBe("0");
  });

  test("with a floating point are written out up to 35 digits and 34 behind the point, and then as the server does", () => {
    const D = "1234567891234567891234567891234567";
    const cases: readonly (readonly [string, number, string])[] = [
      ["15", -1, "1.5"],
      ["-12", -4, "-0.0012"],
      ["1", -34, `0.${"0".repeat(33)}1`],
      ["1", -35, "1e-35"],
      [D, -34, `0.${D}`],
      [D, -35, `${D[0]}.${D.slice(1)}e-2`],
      ["1", 34, `1${"0".repeat(34)}`],
      ["1", 35, "1e35"],
      [D, 1, `${D}0`],
      [D, 2, `${D[0]}.${D.slice(1)}e35`],
      ["-15", 99, "-1.5e100"],
      ["1", -6_176, "1e-6176"],
      ["1", 6_144, "1e6144"],
      // A zero at the end is no digit, whether the server sends one or not.
      [`1${"0".repeat(33)}`, 6_111, "1e6144"],
      ["150", -2, "1.5"],
      ["100", -36, `0.${"0".repeat(33)}1`],
      ["0", 5, "0"],
      ["0", -6_176, "0"],
    ];
    for (const [digits, exponent, shown] of cases) {
      const value = BigInt(digits);
      const negative = digits.startsWith("-");
      expect(read(5, floating(negative ? -value : value, exponent, negative))).toBe(shown);
    }
    expect(read(5, Buffer.concat([Buffer.alloc(15), Buffer.of(0x70)]))).toBeNull();
  });

  test("of REAL are the shortest with the same 32 bits, and of DOUBLE themselves", () => {
    const real = (value: number): unknown => {
      const bytes = Buffer.alloc(4);
      bytes.writeFloatLE(value);
      return read(6, bytes);
    };
    expect([real(0.1), real(16_777_217), real(3.402_823_5e38), real(0)]).toEqual([0.1, 16_777_216, 3.402_823_5e38, 0]);
    // Of nine digits, of nine with fewer in its shortest form, and of eight.
    expect([real(0.000_117_634_394), real(1.000_000_12), real(16_777.217)]).toEqual([
      0.000_117_634_394, 1.000_000_1, 16_777.217,
    ]);
    const double = Buffer.alloc(8);
    double.writeDoubleLE(0.1);
    expect(read(7, double)).toBe(0.1);
    expect([read(6, Buffer.alloc(4, 255)), read(7, Buffer.alloc(8, 255))]).toEqual([null, null]);
  });

  test("and BOOLEAN has three values", () => {
    expect([0, 1, 2].map((value) => read(28, Buffer.of(value)))).toEqual([false, null, true]);
    expect(() => read(28, Buffer.of(3))).toThrow(MalformedError);
  });
});

describe("dates and times", () => {
  const int = (value: number): Buffer => {
    const bytes = Buffer.alloc(4);
    bytes.writeInt32LE(value);
    return bytes;
  };

  test("are the server's text: the days before 1582-10-15 are Julian", () => {
    const days = { 1: "0001-01-01", 577_737: "1582-10-04", 577_738: "1582-10-15", 3_652_061: "9999-12-31" };
    for (const [day, text] of Object.entries(days)) expect([day, dateText(Number(day))]).toEqual([day, text]);
    for (const [day, text] of Object.entries(days)) expect([day, read(63, int(Number(day)))]).toEqual([day, text]);
  });

  test("have a value for NULL and one for the empty date, and nothing past them", () => {
    const absent = {
      61: long(BigInt("3155380704000000001")),
      62: long(315_538_070_401),
      63: int(3_652_062),
      64: int(86_402),
    };
    for (const [code, bytes] of Object.entries(absent)) {
      expect([code, read(Number(code), bytes)]).toEqual([code, null]);
      expect([code, read(Number(code), Buffer.alloc(bytes.length))]).toEqual([code, ""]);
      expect(() => read(Number(code), Buffer.alloc(bytes.length, 0xff))).toThrow(MalformedError);
    }
    expect([read(64, int(1)), read(64, int(86_400))]).toEqual(["00:00:00", "23:59:59"]);
    expect(read(62, long(1))).toBe("0001-01-01 00:00:00");
    expect(read(61, long(2))).toBe("0001-01-01 00:00:00.0000001");
    expect(read(61, long(BigInt("3155380704000000000")))).toBe("9999-12-31 23:59:59.9999999");
  });
});

describe("texts and bytes", () => {
  test("are CESU-8, and bytes are hexadecimal", () => {
    for (const code of [8, 9, 10, 11, 29, 30, 52]) {
      expect(read(code, sized(Buffer.from("eda0bdedb880", "hex")))).toBe("😀");
      expect(read(code, Buffer.of(255))).toBeNull();
      expect(read(code, Buffer.of(0))).toBe("");
    }
    for (const code of [12, 13, 74, 75]) expect(read(code, sized(Buffer.of(0, 255)))).toBe("\\x00ff");
    expect(binaryText(Buffer.alloc(0))).toBe("\\x");
  });

  test("of an ALPHANUM that is a number have its zeros", () => {
    expect(read(55, sized(Buffer.concat([Buffer.of(0x84), Buffer.from("12")])))).toBe("0012");
    expect(read(55, sized(Buffer.concat([Buffer.of(0x04), Buffer.from("a1")])))).toBe("a1");
  });

  test("of a large object are its first ones, with what it has in all", () => {
    const cell = (options: number, characters: number, bytes: number, first: Buffer): Buffer => {
      const length = Buffer.alloc(4);
      length.writeInt32LE(first.length);
      return Buffer.concat([Buffer.of(3, options, 0, 0), long(characters), long(bytes), long(9), length, first]);
    };
    const value = read(26, cell(2, 5_000, 9_000, Buffer.from("ab"))) as LongValue;
    expect(value).toBeInstanceOf(LongValue);
    expect(value).toMatchObject({ characters: 5_000, bytes: 9_000, first: Buffer.from("ab"), whole: false });
    expect((read(27, cell(6, 2, 2, Buffer.from("ab"))) as LongValue).whole).toBe(true);
    expect(read(25, Buffer.of(0, 1))).toBeNull();
    for (const [characters, bytes] of [
      [-1, 5],
      [5, 1],
      [5, -1],
    ]) {
      expect(() => read(26, cell(2, characters as number, bytes as number, Buffer.from("ab")))).toThrow(MalformedError);
    }
  });
});

test("a type is shown as SQL declares it", () => {
  const cases: readonly (readonly [number, number, number, string])[] = [
    [3, 10, 0, "INTEGER"],
    [11, 20, 0, "NVARCHAR(20)"],
    [81, 10, 2, "DECIMAL(10,2)"],
    [5, 34, 32_767, "DECIMAL"],
    [5, 16, 32_767, "SMALLDECIMAL"],
    [26, 0, 0, "NCLOB"],
    [61, 27, 7, "TIMESTAMP"],
    [99, 0, 0, "type 99"],
  ];
  for (const [code, length, scale, name] of cases) expect(typeName({ name: "A", code, length, scale })).toBe(name);
});

test("a type that is not known ends the read with a way around it", () => {
  const reading = (): unknown => cellReader({ name: "V", code: 99, length: 0, scale: 0 }, (name) => `<${name}>`);
  expect(reading).toThrow(HanaError);
  expect(reading).toThrow("Column <V> has a type this provider does not read (type 99). Cast it to NVARCHAR.");
});
