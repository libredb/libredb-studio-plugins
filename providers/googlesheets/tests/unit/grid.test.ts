import { describe, expect, test } from "bun:test";
import type { Rectangle } from "../../src/a1";
import type { JsonObject } from "../../src/client";
import { onlySheet, readSheet } from "../../src/grid";
import { number, text } from "../helpers/cells";
import { failure } from "../helpers/failure";

const properties = { title: "Orders", gridProperties: { rowCount: 1_000, columnCount: 26 } };
const rowData = (...rows: readonly unknown[][]) => rows.map((values) => (values.length === 0 ? {} : { values }));
const HEADER: Rectangle = { top: 0, left: 0, bottom: 1, right: 2 };
const ROWS: Rectangle = { top: 1, left: 0, bottom: 3, right: 2 };
const FAR: Rectangle = { top: 500, left: 0, bottom: 502, right: 2 };
const names = { rowData: rowData([text("Id"), text("Total")]) };
const read = (data: unknown, asked = [HEADER, ROWS]) => readSheet({ properties, data } as JsonObject, asked);

describe("the blocks of an answer", () => {
  const rows = { startRow: 1, rowData: rowData([number(1)], [number(2), number(3)]) };

  test.each([
    ["in the order asked for", [names, rows]],
    ["in the other order", [rows, names]],
    ["as one block", [{ rowData: [...names.rowData, ...rows.rowData] }]],
  ])("are told apart by their place: %s", (_what, data) => {
    const grid = read(data);
    expect(grid.rowsOf(HEADER)).toEqual([[text("Id"), text("Total")]]);
    expect(grid.rowsOf(ROWS)).toEqual([[number(1)], [number(2), number(3)]]);
    expect([grid.rows, grid.columns]).toEqual([1_000, 26]);
  });

  test("without a row, without any block, or as one that holds the header alone, have no value", () => {
    expect(read([names, { startRow: 1 }]).rowsOf(ROWS)).toEqual([]);
    expect(read(undefined).rowsOf(ROWS)).toEqual([]);
    expect(read([names]).rowsOf(ROWS)).toEqual([]);
    expect(read([names, { startRow: 500 }], [HEADER, FAR]).rowsOf(FAR)).toEqual([]);
  });

  test("a row between others keeps its place", () => {
    expect(read([names, { startRow: 1, rowData: rowData([], [number(2)]) }]).rowsOf(ROWS)).toEqual([[], [number(2)]]);
  });

  test("of two rectangles that begin at one place are the same cells, the wider answer read", () => {
    const wide = { ...HEADER, right: 4 };
    const cells = [text("a"), text("b"), text("c"), text("d")];
    const grid = read([{ rowData: rowData(cells.slice(0, 2)) }, { rowData: rowData(cells) }], [HEADER, wide]);
    expect(grid.rowsOf(wide)).toEqual([cells]);
    expect(grid.rowsOf(HEADER)).toEqual([cells.slice(0, 2)]);
  });

  test.each([
    ["at a place nobody asked for", [names, { startRow: 2, rowData: rowData([number(1)]) }]],
    ["at another column", [names, { startRow: 1, startColumn: 1, rowData: rowData([number(1)]) }]],
    ["wider than asked", [names, { startRow: 1, rowData: rowData([number(1), number(2), number(3)]) }]],
    ["longer than asked", [names, { startRow: 1, rowData: rowData([number(1)], [number(2)], [number(3)]) }]],
    ["without the header", [rows]],
  ])("that begin or reach elsewhere are refused: %s", async (_what, data) => {
    expect((await failure(() => read(data))).message).toBe(
      "Google answered other cells than asked for. Nothing is shown.",
    );
  });

  test("a block that is missing where the header is not right above is refused", async () => {
    expect((await failure(() => read([names], [HEADER, FAR]))).message).toContain("other cells");
  });

  test.each([
    ["a place that is no number", [{ startRow: "1" }]],
    ["a place below zero", [{ startRow: -1 }]],
    ["rows that are no list", [{ rowData: {} }]],
    ["values that are no list", [{ rowData: [{ values: {} }] }]],
  ])("of another form are not Google's: %s", async (_what, data) => {
    expect((await failure(() => read(data))).message).toContain("did not answer as");
  });
});

describe("the sheet of an answer", () => {
  test("has the id that is expected, 0 where it is left out", () => {
    expect(onlySheet({ sheets: [{ properties }] }, 0)).toEqual({ properties });
  });

  test("of another id has taken the title since", async () => {
    const sheets = [{ properties: { ...properties, sheetId: 7 } }];
    expect((await failure(() => onlySheet({ sheets }, 0))).facts.stale).toBe(true);
  });

  test.each([[[]], [[{ properties }, { properties }]], [[{}]]])("is exactly one", async (sheets) => {
    expect((await failure(() => onlySheet({ sheets }, 0))).message).toContain("did not answer as");
  });
});
