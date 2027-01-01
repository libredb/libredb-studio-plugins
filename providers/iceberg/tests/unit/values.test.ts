/** Cells. */
import { expect, test } from "bun:test";
import { parseExact } from "@libredb/provider-sdk/values";
import type { Figure } from "../../src/answers";
import { CELL_CHARACTERS, countCell, cutRow, defaultCell, numberCell, timeCell } from "../../src/values";

const big = parseExact("9007199254740993") as Figure;

test("a number keeps its digits", () => {
  expect([5, big, undefined].map(numberCell)).toEqual([5, "9007199254740993", null]);
  expect(["5", "-3", "9007199254740993", "x", "", undefined].map(countCell)).toEqual([
    5,
    -3,
    "9007199254740993",
    "x",
    "",
    null,
  ]);
});

test("a time is one in UTC, or its digits where its year has not four of them", () => {
  const times = [1_798_809_130_284, 0, -62_135_596_800_000, 253_402_300_799_999];
  expect(times.map(timeCell)).toEqual([
    "2027-01-01T13:12:10.284Z",
    "1970-01-01T00:00:00.000Z",
    "0001-01-01T00:00:00.000Z",
    "9999-12-31T23:59:59.999Z",
  ]);
  expect([253_402_300_800_000, -62_135_596_800_001, big, undefined].map(timeCell)).toEqual([
    "253402300800000",
    "-62135596800001",
    "9007199254740993",
    null,
  ]);
});

test("a default is a value, or JSON where it is made of others", () => {
  expect([undefined, null, "a", 1, false, big, { a: [1] }].map(defaultCell)).toEqual([
    null,
    null,
    "a",
    1,
    false,
    "9007199254740993",
    '{"a":[1]}',
  ]);
});

test("a long text is cut, a member of an object too, and never within a character", () => {
  const short = ["a", 1, null, { a: "b" }];
  expect(cutRow(short)).toEqual({ row: short, cut: false });
  const long = "x".repeat(CELL_CHARACTERS + 1);
  expect(cutRow([long, { a: long, b: "c" }])).toEqual({
    row: [long.slice(1), { a: long.slice(1), b: "c" }],
    cut: true,
  });
  const split = `${"x".repeat(CELL_CHARACTERS - 1)}\u{1f600}`;
  expect(cutRow([split]).row).toEqual(["x".repeat(CELL_CHARACTERS - 1)]);
});
