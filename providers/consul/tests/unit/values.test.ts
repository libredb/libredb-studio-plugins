/** What the server answers as cells: text, bytes, nothing, the cut, and numbers a double cannot hold. */
import { describe, expect, test } from "bun:test";
import { parseExact } from "../../src/answer";
import { CELL_BYTES, numberCell, shownData, textCell } from "../../src/values";

describe("a value", () => {
  test.each([
    ["text", Buffer.from("höhe\n"), { value: "höhe\n", encoding: "utf8", cut: false }],
    ["JSON, which stays as it was written", Buffer.from('{"a": 1.0}'), { value: '{"a": 1.0}', encoding: "utf8" }],
    ["bytes that are no text", Buffer.from([0xff, 0xfe]), { value: "//4=", encoding: "base64" }],
    ["text with a NUL", Buffer.from("a\0"), { value: "YQA=", encoding: "base64" }],
    ["nothing", Buffer.alloc(0), { value: "", encoding: "empty", cut: false }],
  ])("%s", (_, data, shown) => {
    expect(shownData(data, false)).toMatchObject(shown);
  });

  test("is base64 where that was asked for, except nothing", () => {
    expect(shownData(Buffer.from("ab"), true)).toEqual({ value: "YWI=", encoding: "base64", cut: false });
    expect(shownData(Buffer.alloc(0), true).encoding).toBe("empty");
  });

  test("is cut at 256 KiB, before a character that would be halved", () => {
    expect(shownData(Buffer.alloc(CELL_BYTES, "a"), false).cut).toBe(false);
    const { value, cut } = shownData(Buffer.from(`${"a".repeat(CELL_BYTES - 1)}é`), false);
    expect([value.length, value.endsWith("a"), cut]).toEqual([CELL_BYTES - 1, true, true]);
    const bytes = shownData(Buffer.alloc(CELL_BYTES, 0xff), false);
    expect([bytes.value.length, bytes.cut]).toEqual([CELL_BYTES, true]);
    expect(Buffer.from(bytes.value, "base64").every((byte) => byte === 0xff)).toBe(true);
  });
});

test("a number keeps its digits", () => {
  expect(numberCell(parseExact("18446744073709551615"))).toBe("18446744073709551615");
  expect(numberCell(parseExact("9007199254740991"))).toBe(9_007_199_254_740_991);
  expect(numberCell("7")).toBeNull();
});

test("an empty text is none", () => {
  expect([textCell(""), textCell("a")]).toEqual([null, "a"]);
});
