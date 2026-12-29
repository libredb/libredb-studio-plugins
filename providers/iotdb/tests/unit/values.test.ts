/** What a cell of each of the server's types becomes, at the ends of its range. */
import { describe, expect, test } from "bun:test";
import { NOT_A_NUMBER, type Precision, valueType } from "../../src/values";

function cell(word: string, write: (bytes: Buffer) => void, precision: Precision = "ms", length = 8): unknown {
  // The value stands behind three bytes of another one.
  const bytes = Buffer.alloc(3 + length, 0xff);
  write(bytes.subarray(3));
  return valueType(word)!.read(bytes, 3, length, precision);
}
const long = (word: string, value: bigint, precision?: Precision) =>
  cell(word, (bytes) => bytes.writeBigInt64BE(value), precision);
const int = (word: string, value: number) => cell(word, (bytes) => bytes.writeInt32BE(value));

describe("a number", () => {
  test("is one where that is exact, and its digits otherwise", () => {
    expect([int("INT32", -(2 ** 31)), int("INT32", 2 ** 31 - 1)]).toEqual([-(2 ** 31), 2 ** 31 - 1]);
    expect(long("INT64", BigInt(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    expect(long("INT64", BigInt("9007199254740993"))).toBe("9007199254740993");
    expect(long("INT64", BigInt("-9223372036854775808"))).toBe("-9223372036854775808");
  });

  test("of 32 bits is the shortest that means the same, and is no less exact", () => {
    const float = (value: number) => cell("FLOAT", (bytes) => bytes.writeFloatBE(value));
    expect([0.1, 1.5, 3.4028235e38, 1e-45, 16_777_216].map(float)).toEqual([
      0.1, 1.5, 3.4028235e38, 1.4013e-45, 16_777_216,
    ]);
    for (let bits = 1; bits < 0x7f800000; bits += 9_999_991) {
      const bytes = Buffer.alloc(4);
      bytes.writeInt32BE(bits);
      const exact = bytes.readFloatBE(0);
      expect(Math.fround(float(exact) as number)).toBe(exact);
    }
  });

  test("that is none is told apart from a null", () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(cell("DOUBLE", (bytes) => bytes.writeDoubleBE(value))).toBe(NOT_A_NUMBER);
      expect(cell("FLOAT", (bytes) => bytes.writeFloatBE(value))).toBe(NOT_A_NUMBER);
    }
    expect(cell("DOUBLE", (bytes) => bytes.writeDoubleBE(0.1))).toBe(0.1);
  });
});

describe("a time", () => {
  test.each<readonly [Precision, bigint, string]>([
    ["ms", BigInt(0), "1970-01-01T00:00:00.000Z"],
    ["ms", BigInt(-1), "1969-12-31T23:59:59.999Z"],
    ["us", BigInt("1700000000123456"), "2023-11-14T22:13:20.123456Z"],
    ["ns", BigInt("1700000000123456789"), "2023-11-14T22:13:20.123456789Z"],
    ["us", BigInt(7), "1970-01-01T00:00:00.000007Z"],
    ["ns", BigInt(5), "1970-01-01T00:00:00.000000005Z"],
    ["ns", BigInt(-1), "1969-12-31T23:59:59.999999999Z"],
    ["ms", BigInt("253402300799999"), "9999-12-31T23:59:59.999Z"],
    ["ms", BigInt("253402300800000"), "253402300800000"],
    ["ms", BigInt("-62135596800000"), "0001-01-01T00:00:00.000Z"],
    ["ms", BigInt("-62135596800001"), "-62135596800001"],
    ["ns", BigInt("9223372036854775807"), "2262-04-11T23:47:16.854775807Z"],
    ["ms", BigInt("-9223372036854775808"), "-9223372036854775808"],
  ])("in %s of %p is %s", (precision, value, expected) => {
    expect(long("TIMESTAMP", value, precision)).toBe(expected);
  });

  test("of a day is the day, or its number where it is none", () => {
    expect([int("DATE", 20_260_228), int("DATE", 10_000_101), int("DATE", 5)]).toEqual([
      "2026-02-28",
      "1000-01-01",
      "5",
    ]);
  });
});

test("a text is text, or its bytes where it is no UTF-8, and a blob is bytes of its own", () => {
  const bytesOf = (word: string, bytes: number[]) =>
    cell(word, (into) => Buffer.from(bytes).copy(into), "ms", bytes.length);
  for (const word of ["TEXT", "STRING"]) {
    expect(bytesOf(word, [0xef, 0xbb, 0xbf, 0x61])).toBe("\ufeffa");
    expect(bytesOf(word, [])).toBe("");
    expect(bytesOf(word, [0x61, 0xff])).toEqual(Uint8Array.from([0x61, 0xff]));
  }
  const blob = bytesOf("BLOB", [1, 2, 3]) as Uint8Array;
  expect(blob).toEqual(Uint8Array.from([1, 2, 3]));
  expect(blob.buffer.byteLength).toBe(3);
});

test("a type the package has no reading for has none", () => {
  expect([valueType("OBJECT"), valueType("VECTOR"), valueType("int32")]).toEqual([undefined, undefined, undefined]);
});
