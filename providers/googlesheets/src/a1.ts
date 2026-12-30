/**
 * Google's A1 form both ways: rectangles in grid numbers, counted from 0 with an end that is not in them, and the
 * letters and numbers a person reads. A sheet's title is always sent in quotes: without them `Orders` may name a range
 * and `B2` a cell.
 */

/** Rows and columns from 0; the ends are not in it, and an open one is infinite. */
export interface Rectangle {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
}

/** The letters of a column counted from 0. */
export function lettersOf(column: number): string {
  let letters = "";
  for (let rest = column + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) {
    letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters;
  }
  return letters;
}

/** The column of `letters`, counted from 0. */
export const columnOf = (letters: string): number =>
  [...letters.toUpperCase()].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1;

/** A cell as a person names it. */
export const cellName = (row: number, column: number): string => `${lettersOf(column)}${row + 1}`;

/** A rectangle as a person names it, its last cell in it. */
export function rectangleName({ top, left, bottom, right }: Rectangle): string {
  return `${cellName(top, left)}:${cellName(bottom - 1, right - 1)}`;
}

/** A rectangle of a sheet as a request names it. */
export const rangeOf = (title: string, rectangle: Rectangle): string =>
  `'${title.replaceAll("'", "''")}'!${rectangleName(rectangle)}`;

const RECTANGLE = /^\$?([A-Z]{1,3})(?:\$?([1-9]\d{0,7}))?:\$?([A-Z]{1,3})(?:\$?([1-9]\d{0,7}))?$/i;

/** Reads `B5:H200`, `B:H` or `B5:H`; undefined for any other text. */
export function readRectangle(text: string): Rectangle | undefined {
  const [, from, first, to, last] = RECTANGLE.exec(text) ?? [];
  if (from === undefined || to === undefined || (first === undefined && last !== undefined)) return undefined;
  const columns = [columnOf(from), columnOf(to)];
  const top = first === undefined ? 1 : Number(first);
  const bottom = last === undefined ? Number.POSITIVE_INFINITY : Number(last);
  return {
    top: Math.min(top, bottom) - 1,
    left: Math.min(...columns),
    bottom: Math.max(top, bottom),
    right: Math.max(...columns) + 1,
  };
}
