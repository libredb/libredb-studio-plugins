/** Stored bytes and figures as cells. */
import { describe, expect, test } from "bun:test";
import { CELL_BYTES, hexOf, idOf, ownerOf, shownData, timeOf } from "../../src/values";

describe("data", () => {
  test("is text where it is UTF-8 without a NUL, and base64 otherwise", () => {
    expect(shownData(Buffer.from('{"a": 1}\n'))).toEqual({ value: '{"a": 1}\n', encoding: "utf8", cut: false });
    expect(shownData(Buffer.from("\u00fc\u0436\u{1f600}"))).toMatchObject({
      value: "\u00fc\u0436\u{1f600}",
      encoding: "utf8",
    });
    expect(shownData(Buffer.from([0xff, 0xfe]))).toEqual({ value: "//4=", encoding: "base64", cut: false });
    expect(shownData(Buffer.from("a\0b"))).toEqual({ value: "YQBi", encoding: "base64", cut: false });
  });

  test("that is empty and none at all stay apart", () => {
    expect(shownData(Buffer.alloc(0))).toEqual({ value: "", encoding: "empty", cut: false });
    expect(shownData(null)).toEqual({ value: null, encoding: null, cut: false });
  });

  test("is cut at 256 KiB, at a whole character", () => {
    expect(shownData(Buffer.alloc(CELL_BYTES, "a")).cut).toBe(false);
    for (const character of ["a", "\u00fc", "\u6f22", "\u{1f600}"]) {
      for (const lead of ["", "x", "xx", "xxx"]) {
        const text = lead + character.repeat(CELL_BYTES + 1);
        const { value, encoding, cut } = shownData(Buffer.from(text));
        expect([encoding, cut, text.startsWith(value ?? "-")]).toEqual(["utf8", true, true]);
        const bytes = Buffer.byteLength(value ?? "");
        expect(bytes).toBeWithin(CELL_BYTES - 3, CELL_BYTES + 1);
      }
    }
  });

  test("is cut as base64 at whole groups", () => {
    const bytes = Buffer.alloc((CELL_BYTES / 4) * 3 + 1, 0xff);
    expect(shownData(bytes.subarray(1))).toMatchObject({ encoding: "base64", cut: false });
    const { value, cut } = shownData(bytes);
    expect([value?.length, cut]).toEqual([CELL_BYTES, true]);
  });
});

test("a number of 64 bits is written in hex, a negative one as its bits", () => {
  expect([BigInt(0), BigInt(31), BigInt("0x7fffffffffffffff"), BigInt(-1)].map(hexOf)).toEqual([
    "0x0",
    "0x1f",
    "0x7fffffffffffffff",
    "0xffffffffffffffff",
  ]);
  expect([BigInt(0), BigInt("0x100000abc0001")].map(ownerOf)).toEqual([null, "0x100000abc0001"]);
});

test("a time is a date, none for 0, and its digits where no date holds it", () => {
  expect(timeOf(BigInt(1_798_000_000_123))).toBe("2026-12-23T04:26:40.123Z");
  expect(timeOf(BigInt(0))).toBeNull();
  expect(timeOf(BigInt(-1))).toBe("1969-12-31T23:59:59.999Z");
  expect(timeOf(BigInt("8640000000000000"))).toBe("+275760-09-13T00:00:00.000Z");
  for (const digits of ["8640000000000001", "9223372036854775807", "-9223372036854775808"]) {
    expect(timeOf(BigInt(digits))).toBe(digits);
  }
});

test("the hash of a digest is left out of its identity", () => {
  expect(idOf({ scheme: "digest", id: "ann:a-hash" })).toBe("ann");
  expect(idOf({ scheme: "digest", id: "ann" })).toBe("ann");
  expect(idOf({ scheme: "ip", id: "fe80::1" })).toBe("fe80::1");
});
