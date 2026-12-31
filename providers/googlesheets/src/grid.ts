/**
 * An answer with cells, held against what was asked for. Blocks are told apart by the place each names, never by their
 * order, and a block that begins or reaches elsewhere is refused, so no row is ever shown in the place of another.
 *
 * Google may answer a header row and the rows right below it as two blocks or as one; both are read.
 */
import { type Rectangle } from "./a1";
import type { JsonObject } from "./client";
import { SheetsError } from "./errors";
import { countOf, isObject, objectsOf } from "./json";
import { notGoogle } from "./refusals";

/** The cells of a row from the left column of its rectangle on; the empty ones at its end are left out. */
export type CellRow = readonly JsonObject[];

export interface Grid {
  /** The size of the whole sheet at the time of the answer. */
  readonly rows: number;
  readonly columns: number;
  /** The rows of one of the rectangles that were asked for, down to its last one that was sent. */
  rowsOf(rectangle: Rectangle): readonly CellRow[];
  /** The merged areas of the sheet as Google sent them. */
  readonly merges: readonly JsonObject[];
}

export const GONE = "The sheet is no longer there under this name. Refresh the tree.";
const OTHER_CELLS = "Google answered other cells than asked for. Nothing is shown.";
const NO_CELLS: CellRow = Object.freeze([]);

const otherCells = () => new SheetsError("connection", OTHER_CELLS);

interface Block {
  readonly top: number;
  readonly left: number;
  readonly rows: readonly CellRow[];
}

function blockOf(data: JsonObject): Block {
  const rows = objectsOf(data.rowData).map(({ values }) => {
    if (values === undefined) return NO_CELLS;
    if (!Array.isArray(values)) throw notGoogle();
    return values as CellRow;
  });
  return { top: countOf(data.startRow), left: countOf(data.startColumn), rows };
}

const isBelow = (upper: Rectangle, lower: Rectangle): boolean =>
  upper.bottom === lower.top && upper.left === lower.left && upper.right === lower.right;

/** Refuses a block that begins at none of the places asked for, or reaches past the rectangles that begin there. */
function requireAsked({ top, left, rows }: Block, asked: readonly Rectangle[]): void {
  const starting = asked.filter((rectangle) => rectangle.top === top && rectangle.left === left);
  if (starting.length === 0) throw otherCells();
  const bottoms = starting.map((upper) => asked.find((lower) => isBelow(upper, lower))?.bottom ?? upper.bottom);
  const width = Math.max(...starting.map(({ right }) => right)) - left;
  if (top + rows.length > Math.max(...bottoms) || rows.some((row) => row.length > width)) throw otherCells();
}

/** The cells of one sheet of an answer. */
export function readSheet(sheet: JsonObject, asked: readonly Rectangle[]): Grid {
  const { properties } = sheet;
  const size = isObject(properties) ? properties.gridProperties : undefined;
  if (!isObject(size)) throw notGoogle();
  const blocks = objectsOf(sheet.data).map(blockOf);
  for (const block of blocks) requireAsked(block, asked);
  const startsAt = ({ top, left }: Rectangle) => blocks.some((block) => block.top === top && block.left === left);
  const isAnswered = (rectangle: Rectangle) =>
    startsAt(rectangle) || asked.some((upper) => isBelow(upper, rectangle) && startsAt(upper));
  // A sheet without a value may be answered without any block.
  if (blocks.length > 0 && !asked.every(isAnswered)) throw otherCells();
  return {
    rows: countOf(size.rowCount),
    columns: countOf(size.columnCount),
    merges: objectsOf(sheet.merges),
    rowsOf({ top, left, bottom, right }) {
      const own = blocks.filter((block) => block.left === left && block.top <= top);
      const last = Math.min(bottom, Math.max(top, ...own.map((block) => block.top + block.rows.length)));
      return Array.from({ length: last - top }, (_, at) => {
        // Two rectangles that begin at one place are two blocks of the same cells, one wider than the other.
        let widest = NO_CELLS;
        for (const block of own) {
          const row = block.rows[top + at - block.top];
          if (row !== undefined && row.length > widest.length) widest = row;
        }
        return widest.length > right - left ? widest.slice(0, right - left) : widest;
      });
    },
  };
}

/** The sheet an answer about one sheet holds; one of another id has taken the title since. */
export function onlySheet(body: JsonObject, sheetId: number): JsonObject {
  const [sheet, ...others] = objectsOf(body.sheets);
  if (sheet === undefined || others.length > 0 || !isObject(sheet.properties)) throw notGoogle();
  if (countOf(sheet.properties.sheetId) !== sheetId) throw new SheetsError("query", GONE, { stale: true });
  return sheet;
}
