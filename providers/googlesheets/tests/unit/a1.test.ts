import { describe, expect, test } from "bun:test";
import { cellName, columnOf, lettersOf, rangeOf, readRectangle, rectangleName } from "../../src/a1";

test.each([
  [1, "A"],
  [26, "Z"],
  [27, "AA"],
  [52, "AZ"],
  [702, "ZZ"],
  [703, "AAA"],
  [18_278, "ZZZ"],
])("column %i is %s, both ways", (column, letters) => {
  expect(lettersOf(column - 1)).toBe(letters);
  expect(columnOf(letters)).toBe(column - 1);
});

test("every column of a wide sheet comes back from its letters", () => {
  for (let column = 0; column < 18_278; column += 1) {
    if (columnOf(lettersOf(column)) !== column) throw new Error(`column ${column}`);
  }
});

test("a rectangle and a cell are named with their last cell in them", () => {
  expect(rectangleName({ top: 4, left: 1, bottom: 200, right: 8 })).toBe("B5:H200");
  expect(cellName(0, 0)).toBe("A1");
});

test.each([
  ["It's", "'It''s'!A1:B2"],
  ["a!b:c", "'a!b:c'!A1:B2"],
  ["Q1 2026", "'Q1 2026'!A1:B2"],
  ["A1", "'A1'!A1:B2"],
  ["''", "''''''!A1:B2"],
  ["\u{1f600}", "'\u{1f600}'!A1:B2"],
  ["x".repeat(100), `'${"x".repeat(100)}'!A1:B2`],
])("the title %j stands in quotes", (title, range) => {
  expect(rangeOf(title, { top: 0, left: 0, bottom: 2, right: 2 })).toBe(range);
});

describe("a rectangle that was typed", () => {
  const open = Number.POSITIVE_INFINITY;
  test.each([
    ["B5:H200", { top: 4, left: 1, bottom: 200, right: 8 }],
    ["$B$5:$H$200", { top: 4, left: 1, bottom: 200, right: 8 }],
    ["b5:h200", { top: 4, left: 1, bottom: 200, right: 8 }],
    ["H200:B5", { top: 4, left: 1, bottom: 200, right: 8 }],
    ["B200:H5", { top: 4, left: 1, bottom: 200, right: 8 }],
    ["B:H", { top: 0, left: 1, bottom: open, right: 8 }],
    ["H:B", { top: 0, left: 1, bottom: open, right: 8 }],
    ["B5:H", { top: 4, left: 1, bottom: open, right: 8 }],
    ["A1:A1", { top: 0, left: 0, bottom: 1, right: 1 }],
  ])("%s", (text, rectangle) => {
    expect(readRectangle(text)).toEqual(rectangle);
  });

  test.each(["", "B5", "5:9", "B:H5", "B0:H5", "Orders!B5:H9", "B5:H9 ", "AAAA1:B2", "B5:H123456789", "B$:H", "B5-H9"])(
    "%j is none",
    (text) => {
      expect(readRectangle(text)).toBeUndefined();
    },
  );
});
