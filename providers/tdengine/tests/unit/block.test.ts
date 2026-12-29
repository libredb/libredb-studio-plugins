/** Blocks as both servers sent them, and every way a block can say what is not so. */
import { describe, expect, test } from "bun:test";
import { readBlock } from "../../src/block";
import { TdengineError } from "../../src/errors";
import type { HeadColumn } from "../../src/session";
import { encodeBlock } from "../helpers/blocks";
import { captured, headOf, VERSIONS } from "../helpers/captures";

const column = (type: number): HeadColumn => ({ name: `c${type}`, type, precision: 0, scale: 0 });

describe.each(VERSIONS)("TDengine %s", (version) => {
  const rowsOf = (sql: string): unknown[][] => {
    const answer = captured(version, sql);
    return answer.blocks.flatMap((bytes) => {
      const block = readBlock(Buffer.from(bytes, "base64"), headOf(answer));
      return Array.from({ length: block.rows }, (_, at) => block.row(at));
    });
  };

  test("a row of every type", () => {
    const [full, empty, nulls, small, large] = rowsOf("select * from nano.types order by ts") as [
      unknown[],
      unknown[],
      unknown[],
      unknown[],
      unknown[],
    ];
    expect(full.slice(0, 15)).toEqual([
      "2024-01-01T00:00:00.123456789Z",
      true,
      -127,
      -32_767,
      -2_147_483_647,
      "-9223372036854775807",
      254,
      65_534,
      4_294_967_294,
      "18446744073709551614",
      3.4e38,
      1.7976931348623157e308,
      'a"b\\c',
      "日本 é 𝄞",
      Uint8Array.of(0, 0xff, 0x10),
    ]);
    // A point in WKB: its byte order, its type and two doubles.
    expect(Buffer.from(full[15] as Uint8Array).toString("hex")).toBe("0101000000000000000000f03f0000000000000040");
    expect(full.slice(16)).toEqual([
      "1234567890123456789012345678.0123456789",
      "1.10",
      "1969-12-31T23:59:59.999999999Z",
    ]);
    expect(empty.slice(12, 15)).toEqual(["", "", new Uint8Array()]);
    expect(nulls.slice(1)).toEqual(Array.from({ length: 18 }, () => null));
    expect([small[10], small[11], small[16], small[17]]).toEqual([0.1, 2.5e-308, "0.0000000001", "-0.05"]);
    expect([large[5], large[11]]).toEqual([Number.MAX_SAFE_INTEGER, 1e21]);
  });

  test("bytes of any length, a tag of JSON and a time in microseconds", () => {
    expect(rowsOf("select * from nano.blobs order by ts").map((row) => row[1])).toEqual([
      Uint8Array.of(0, 0xff, 0x10),
      null,
    ]);
    expect(rowsOf("select v, info from power.jt")).toEqual([[1, expect.stringMatching(/^\{.*"a":1.*\}$/)]]);
    expect(rowsOf("select * from micro.t")).toEqual([["2024-01-01T00:00:00.123456Z", 1]]);
  });

  test("a column without a type of its own", () => {
    expect(rowsOf("select sqrt(-1), 1.5, 'x', null")[0]!.slice(1)).toEqual([1.5, "x", null]);
  });
});

test("the 8th and the 9th row have bits of their own", () => {
  const values = Array.from({ length: 17 }, (_, at) => [at % 2 === 0 || at === 7 ? null : at]);
  const block = readBlock(encodeBlock([column(4)], values), [column(4)]);
  expect(Array.from({ length: block.rows }, (_, at) => block.row(at))).toEqual(values);
});

test("a column of a type that is not known is null, and those behind it are read", () => {
  const columns = [column(99), column(4)];
  const bytes = encodeBlock([column(4), column(4)], [[1, 2]]);
  bytes[28] = 99;
  expect(readBlock(bytes, columns).row(0)).toEqual([null, 2]);
});

describe("a block that says what is not so", () => {
  const columns = [column(4), column(8)];
  const good = (): Buffer =>
    encodeBlock(columns, [
      [1, "ab"],
      [2, null],
    ]);
  /** The place of the offsets of the second column: behind the head, a bitmap and two numbers. */
  const OFFSETS = 28 + 2 * 9 + 1 + 8;
  const changed = (change: (bytes: Buffer) => void) => (): Buffer => {
    const bytes = good();
    change(bytes);
    return bytes;
  };

  test("the block itself is read", () => {
    const block = readBlock(good(), columns);
    expect([block.row(0), block.row(1)]).toEqual([
      [1, "ab"],
      [2, null],
    ]);
  });

  test("is refused where it has less than no rows and nothing else", () => {
    const empty = encodeBlock([column(4)], []);
    expect(readBlock(empty, [column(4)]).rows).toBe(0);
    empty.writeInt32LE(-1, 8);
    expect(() => readBlock(empty, [column(4)])).toThrow(TdengineError);
  });

  test.each<readonly [string, () => Buffer]>([
    ["is shorter than its head", () => Buffer.alloc(20)],
    ["ends early", () => good().subarray(0, -1)],
    ["goes on", () => Buffer.concat([good(), Buffer.alloc(1)])],
    ["states another length", changed((bytes) => bytes.writeInt32LE(5, 4))],
    ["has another number of columns", changed((bytes) => bytes.writeInt32LE(3, 12))],
    ["has less than no rows", changed((bytes) => bytes.writeInt32LE(-1, 8))],
    ["has more rows than bytes", changed((bytes) => bytes.writeInt32LE(1_000, 8))],
    ["has a column of another type", changed((bytes) => bytes.writeUInt8(5, 28))],
    ["has a column of less than no bytes", changed((bytes) => bytes.writeInt32LE(-1, 38))],
    ["has a column larger than itself", changed((bytes) => bytes.writeInt32LE(1_000, 42))],
    ["has values too short for their type", changed((bytes) => bytes.writeInt32LE(7, 38))],
    ["has a value before its column", changed((bytes) => bytes.writeInt32LE(-2, OFFSETS))],
    ["has a value behind its column", changed((bytes) => bytes.writeInt32LE(3, OFFSETS))],
    ["has a value longer than its column", changed((bytes) => bytes.writeUInt16LE(3, OFFSETS + 8))],
  ])("%s", (_, make) => {
    const read = () => readBlock(make(), columns).row(0);
    expect(read).toThrow(TdengineError);
    expect(read).toThrow("cannot read");
  });

  test("hides a column that is too short behind one that is longer", () => {
    const bytes = good();
    bytes.writeInt32LE(7, 38);
    bytes.writeInt32LE(bytes.readInt32LE(42) + 1, 42);
    expect(() => readBlock(bytes, columns)).toThrow("cannot read");
  });

  test("holds bytes behind its last column and counts them in its length", () => {
    const bytes = Buffer.concat([good(), Buffer.alloc(3)]);
    bytes.writeInt32LE(bytes.length, 4);
    expect(() => readBlock(bytes, columns)).toThrow("cannot read");
  });

  test("names rows and no column", () => {
    const bytes = Buffer.alloc(29);
    bytes.writeInt32LE(29, 4);
    bytes.writeInt32LE(1, 8);
    expect(() => readBlock(bytes, [])).toThrow("cannot read");
  });
});
