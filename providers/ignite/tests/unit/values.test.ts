/** Each type as the servers sent it, and the forms no capture holds. */
import { describe, expect, test } from "bun:test";
import { Reader } from "../../src/codec";
import { IgniteError } from "../../src/errors";
import { classHash } from "../../src/names";
import { type Cell, JavaClass, Moment, passOver, readCell, shortestFloat, typeWord } from "../../src/values";
import { capturedRead, SERVERS } from "../helpers/captures";
import { i32, i64, text } from "../helpers/fake-ignite";

/** Reads one value both ways, which have to end at the same byte. */
function read(...bytes: readonly (Buffer | readonly number[])[]): Cell {
  const whole = Buffer.concat(bytes.map((each) => Buffer.from(each)));
  const reader = new Reader(whole);
  const cell = readCell(reader);
  const passed = new Reader(whole);
  passOver(passed);
  expect([reader.left, passed.left]).toEqual([0, 0]);
  return cell;
}
const told = (work: () => unknown): string => {
  try {
    return JSON.stringify(work());
  } catch (error) {
    return error instanceof IgniteError ? `${error.kind}: ${error.message}` : String(error);
  }
};
const float = (value: number): Buffer => {
  const bytes = Buffer.alloc(5, 5);
  bytes.writeFloatLE(value, 1);
  return bytes;
};
const double = (value: number): Buffer => {
  const bytes = Buffer.alloc(9, 6);
  bytes.writeDoubleLE(value, 1);
  return bytes;
};
const decimal = (scale: number, hex: string): Cell => {
  const bytes = Buffer.from(hex, "hex");
  return read([30], i32(scale), i32(bytes.length), bytes);
};

describe.each(SERVERS)("every type as %s sends it", (server) => {
  test("at its ends and as null", async () => {
    const { columns, rows } = await capturedRead(server)("SELECT * FROM T_ALL ORDER BY ID", 10);
    const row = (at: number): Record<string, Cell | undefined> =>
      Object.fromEntries(columns.map((name, column) => [name, rows[at]![column]]));
    const { DA, TM, TS, C: padded, ...first } = row(0);
    expect(first).toEqual({
      ID: 1,
      B: true,
      TI: 127,
      SI: 32_767,
      BI: "9223372036854775807",
      DE: "12345678901234567890.0123456789",
      DE2: first.DE2!,
      R: 0.1,
      D: 0.1,
      V: "x",
      V2: "çığ 𝄞",
      U: "550e8400-e29b-41d4-a716-446655440000",
      BN: Uint8Array.of(10, 11, 12, 13),
      VB: Uint8Array.of(0, 255),
    });
    // A DECIMAL without a scale keeps the fraction on one engine and loses it on the other.
    expect(["1.5", "1.50", "1", "2"]).toContain(first.DE2 as string);
    expect((padded as string).trim()).toBe("ab");
    expect([DA, TM, TS].map((cell) => (cell as Moment).form)).toEqual(["DATE", "TIME", "TIMESTAMP"]);
    expect(row(1)).toMatchObject({
      B: false,
      TI: -128,
      SI: -32_768,
      BI: "-9223372036854775808",
      DE: "-0.0000000001",
      DE2: "-123",
      R: -3.4e38,
      D: 1.7976931348623157e308,
      V: "",
      U: "00000000-0000-0000-0000-000000000001",
      VB: new Uint8Array(),
    });
    const { ID, DE: _, ...nulls } = row(2);
    expect([ID, ...new Set(Object.values(nulls))]).toEqual([3, null]);
    expect(row(3)).toMatchObject({ BI: "9007199254740993", DE: "-1234567890123456789012345678.0123456789" });
  });
});

test("a whole number is a number as long as it is one exactly", () => {
  const long = (value: bigint): Cell => read([4], i64(value));
  expect([long(BigInt(-5)), long(BigInt("9007199254740991")), long(BigInt("9007199254740992"))]).toEqual([
    -5,
    9_007_199_254_740_991,
    "9007199254740992",
  ]);
  expect([read([1, 0xff]), read([2, 0xff, 0xff]), read([3], i32(-1)), read([7, 0x41, 0])]).toEqual([-1, -1, -1, "A"]);
});

test("a float is the shortest number that is the same one, and one that is no number stays as it is", () => {
  // The last is of six digits, and a number of seven beside it is the same float.
  const written = [0.1, -3.4e38, 16_777_216, 0.333_333_34, 9.65499e-13];
  expect(written.map((value) => shortestFloat(Math.fround(value)))).toEqual(written);
  expect([read(float(Number.NaN)), read(double(Number.POSITIVE_INFINITY)), read(double(-0))]).toEqual([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    -0,
  ]);
});

describe("a decimal", () => {
  test("has every digit of its scale, and its sign in its first bit", () => {
    expect([decimal(0, "05"), decimal(2, "05"), decimal(2, "85"), decimal(3, "3039"), decimal(1, "00")]).toEqual([
      "5",
      "0.05",
      "-0.05",
      "12.345",
      "0.0",
    ]);
  });

  test("of an unusual scale or size is not written out", () => {
    expect([decimal(-3, "05"), decimal(1_001, "05")]).toEqual(["5E+3", "5E-1001"]);
    expect(decimal(0, "11".repeat(1_025))).toBe("<DECIMAL, 1,025 bytes>");
    expect(told(() => decimal(0, ""))).toBe("connection: Ignite sent a message this package cannot read.");
  });
});

describe("a form of Java's own", () => {
  const java = (...bytes: readonly (Buffer | readonly number[])[]): Cell => {
    const inner = Buffer.concat(bytes.map((each) => Buffer.from(each)));
    return read([254], i32(inner.length), inner);
  };

  test("is a date, a class or an enum where it is one of these", () => {
    expect(java([0x66], i32(classHash("java.sql.Date")), [0, 0], i64(86_400_000))).toEqual(
      new Moment("DATE", 86_400_000, 0),
    );
    expect(java([0x1c], i32(classHash("java.lang.Integer")))).toEqual(new JavaClass(classHash("java.lang.Integer")));
    const name = Buffer.from("PARTITIONED");
    expect(java([0xfe, 0xac, 0xed, 0, 5, 0x7e, 0x74, 0, name.length], name)).toBe("PARTITIONED");
  });

  test("is only counted otherwise, and so is an enum of another ending", () => {
    expect(java([1, 2, 3])).toBe("<Java object, 3 bytes>");
    expect(java([])).toBe("<Java object, 0 bytes>");
    expect(java([0xfe, 0xac, 0xed])).toBe("<Java object, 3 bytes>");
    expect(java([0xfe, 0xac, 0xed, 0, 5, 0x74, 0, 9, 0x41])).toBe("<Java object, 9 bytes>");
  });
});

describe("a value with others in it", () => {
  test.each<readonly [string, Buffer, string]>([
    ["an array of numbers", Buffer.concat([Buffer.from([14]), i32(2), i32(1), i32(2)]), "<ARRAY, 13 bytes>"],
    [
      "an array of texts",
      Buffer.concat([Buffer.from([20]), i32(2), text("a"), Buffer.from([101])]),
      "<ARRAY, 12 bytes>",
    ],
    ["a row", Buffer.concat([Buffer.from([23]), i32(-1), i32(1), text("a")]), "<ROW, 15 bytes>"],
    ["a row of a named class", Buffer.concat([Buffer.from([23]), i32(0), text("a.B"), i32(0)]), "<ROW, 17 bytes>"],
    ["a list", Buffer.concat([Buffer.from([24]), i32(1), Buffer.from([1]), text("a")]), "<COLLECTION, 12 bytes>"],
    ["a map", Buffer.concat([Buffer.from([25]), i32(1), Buffer.from([1]), text("a"), text("b")]), "<MAP, 18 bytes>"],
    ["an enum", Buffer.concat([Buffer.from([28]), i32(5), i32(1)]), "<ENUM, 9 bytes>"],
    ["a wrapped object", Buffer.concat([Buffer.from([27]), i32(2), Buffer.from([1, 2]), i32(0)]), "<OTHER, 11 bytes>"],
    ["a word on one above", Buffer.concat([Buffer.from([102]), i32(5)]), "<see above>"],
  ])("%s is told by its type and size", (_, bytes, words) => {
    expect(read(bytes)).toBe(words);
  });

  test("a wrapped object begins inside of its bytes", () => {
    for (const offset of [-1, 2, 0x7fffffff]) {
      const wrapped = Buffer.concat([Buffer.from([27]), i32(2), Buffer.from([1, 2]), i32(offset)]);
      expect(told(() => read(wrapped))).toBe("connection: Ignite sent a message this package cannot read.");
    }
  });

  test("an object is passed over by the length it states", () => {
    const object = Buffer.alloc(30, 0);
    object[0] = 103;
    object.writeInt32LE(30, 12);
    expect(read(object)).toBe("<OTHER, 30 bytes>");
    for (const length of [-1, 0, 23, 31, 0x7fffffff]) {
      object.writeInt32LE(length, 12);
      expect(told(() => read(object))).toBe("connection: Ignite sent a message this package cannot read.");
    }
  });

  test("nested deep costs no depth of calls", () => {
    const levels = 200_000;
    const nested = Buffer.alloc(levels * 6 + 1, 101);
    for (let at = 0; at < levels; at += 1) {
      nested[at * 6] = 24;
      nested.writeInt32LE(1, at * 6 + 1);
    }
    expect(read(nested)).toBe("<COLLECTION, 1,200,001 bytes>");
  });
});

test("a code nobody knows has no end, and is named", () => {
  expect(told(() => read([200, 1, 2]))).toBe(
    "query: The result holds a value of type code 200, which this package does not know.",
  );
});

test("a column has the type of its first value", () => {
  const words = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 30, 14, 20, 23, 25, 38, 103].map((code) => typeWord(code, 1));
  expect(words).toEqual(
    "TINYINT SMALLINT INT BIGINT REAL DOUBLE CHAR BOOLEAN VARCHAR UUID VARBINARY DECIMAL ARRAY ARRAY ROW MAP ENUM OTHER".split(
      " ",
    ),
  );
  expect(typeWord(254, new Moment("DATE", 0, 0))).toBe("DATE");
});
