/** What a cell shows of a stored value. */
import { expect, test } from "bun:test";
import { parseExact } from "../../src/answer";
import { shownFigure, shownMoment, shownValue, VALUE_BYTES } from "../../src/values";

const whole = (value: Buffer) => shownValue(value, value.length);

test("text is text, and bytes that are none are base64", () => {
  for (const text of ["hello", '{"a":1}', "şeker 😀", " \t\r\n"]) {
    expect(whole(Buffer.from(text))).toEqual({ text, encoding: "utf8", cut: false });
  }
  for (const bytes of [[0], [0x61, 0], [0xff, 0xfe], [0xc3]]) {
    const value = Buffer.from(bytes);
    expect(whole(value)).toEqual({ text: value.toString("base64"), encoding: "base64", cut: false });
  }
  expect(whole(Buffer.alloc(0))).toEqual({ text: "", encoding: null, cut: false });
});

test("a long text is cut at a whole character", () => {
  const { text, encoding, cut } = whole(Buffer.from(`${"a".repeat(VALUE_BYTES - 1)}ş and more`));
  expect([text.length, encoding, cut]).toEqual([VALUE_BYTES - 1, "utf8", true]);
  expect(whole(Buffer.from("a".repeat(VALUE_BYTES)))).toMatchObject({ encoding: "utf8", cut: false });
  for (const [character, back] of [
    ["😀", 1],
    ["😀", 3],
    ["€", 2],
  ] as const) {
    const value = Buffer.concat([Buffer.alloc(VALUE_BYTES - back, "a"), Buffer.from(character)]);
    expect(whole(value)).toMatchObject({ text: "a".repeat(VALUE_BYTES - back), cut: true });
  }
});

test("long bytes are cut so that their base64 fits, and what was not kept counts", () => {
  const bytes = Buffer.alloc((VALUE_BYTES / 4) * 3 + 1, 0xff);
  expect(whole(bytes)).toMatchObject({ encoding: "base64", cut: true });
  expect(whole(bytes).text.length).toBe(VALUE_BYTES);
  expect(whole(bytes.subarray(1))).toMatchObject({ encoding: "base64", cut: false });
  expect(shownValue(Buffer.from([0xff]), 2)).toMatchObject({ cut: true });
});

test("a figure keeps its digits, and a moment is a time after 1970", () => {
  expect([3, parseExact("9007199254740993"), "3", null].map(shownFigure)).toEqual([3, "9007199254740993", null, null]);
  expect(shownMoment(1_700_000_000_123)).toBe("2023-11-14T22:13:20.123Z");
  for (const value of [0, -1, 1.5, "1", undefined, 1e300]) expect(shownMoment(value)).toBeNull();
});
