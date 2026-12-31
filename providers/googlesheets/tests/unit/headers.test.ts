import { expect, test } from "bun:test";
import { columnNames, headedColumns, headerTexts } from "../../src/headers";
import { fault, number, text, truth } from "../helpers/cells";

const namesOf = (cells: readonly object[], width = cells.length, left = 0) =>
  columnNames(headerTexts(cells as never, width), left);

test("a header says its column's name, and letters stand in for one that says nothing", () => {
  const cells = [
    text("Id"),
    {},
    text("   "),
    text("\u200b\u00a0"),
    fault("REF"),
    number(2_026),
    number(46_386, "DATE"),
    truth(true),
  ];
  expect(namesOf(cells)).toEqual(["Id", "B", "C", "D", "E", "2026", "2026-12-30", "true"]);
});

test("a name that stands twice is numbered, a column's own letters among them", () => {
  expect(namesOf([text("Total"), text("Total"), text("total")])).toEqual(["Total", "Total (2)", "total"]);
  expect(namesOf([text("B"), {}])).toEqual(["B", "B (2)"]);
  expect(namesOf([{}, text("A")])).toEqual(["A", "A (2)"]);
});

test("letters count from the first column of the sheet, not of the rectangle", () => {
  expect(namesOf([], 3, 25)).toEqual(["Z", "AA", "AB"]);
});

test("a name is cut at 200 characters and never in the middle of one", () => {
  expect(namesOf([text("x".repeat(201))])[0]).toHaveLength(200);
  expect(namesOf([text(`${"x".repeat(199)}\u{1f600}`)])[0]?.isWellFormed()).toBe(true);
});

test("the headed columns end with the last one that has a header", () => {
  expect(headedColumns(headerTexts([text("a"), {}, text("c"), {}] as never, 26))).toBe(3);
  expect(headedColumns(headerTexts([], 26))).toBe(0);
});
