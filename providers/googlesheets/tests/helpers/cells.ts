/** Cells and sheets as the scripted server holds them, written short. */
import type { Cell, FakeSheet, Json } from "./fake-google-sheets";

export const text = (value: string): Cell => ({ effectiveValue: { stringValue: value }, formattedValue: value });
export const number = (value: number, type?: string, pattern?: string): Cell => ({
  effectiveValue: { numberValue: value },
  formattedValue: `shown ${value}`,
  ...(type === undefined
    ? {}
    : { effectiveFormat: { numberFormat: { type, ...(pattern === undefined ? {} : { pattern }) } } }),
});
export const truth = (value: boolean): Cell => ({ effectiveValue: { boolValue: value }, formattedValue: `${value}` });
export const fault = (type: string): Cell => ({
  effectiveValue: { errorValue: { type, message: "Made words that repeat a cell" } },
  formattedValue: "#ERROR",
});
export const formula = (written: string, cell: Cell): Cell => ({
  ...cell,
  userEnteredValue: { formulaValue: written },
});

type Short = string | number | boolean | null | Cell;
const cellOf = (value: Short): Cell | null => {
  if (value === null) return null;
  if (typeof value === "string") return text(value);
  if (typeof value === "number") return number(value);
  return typeof value === "boolean" ? truth(value) : value;
};

/** A sheet of `rows`, in a grid of Google's usual 1,000 rows and 26 columns where nothing else is said. */
export const sheet = (id: number, title: string, rows: readonly (readonly Short[])[], more: Partial<FakeSheet> = {}) =>
  ({ id, title, rows: 1_000, columns: 26, cells: rows.map((row) => row.map(cellOf)), ...more }) satisfies FakeSheet;

/** A rectangle from 0 and without its end, as the API writes one: a place at 0 is left out. */
export const gridRange = (sheetId: number, top: number, left: number, bottom: number, right: number): Json => ({
  ...(sheetId === 0 ? {} : { sheetId }),
  ...(top === 0 ? {} : { startRowIndex: top }),
  endRowIndex: bottom,
  ...(left === 0 ? {} : { startColumnIndex: left }),
  endColumnIndex: right,
});
