/** The rectangle a request reads and the row its names stand in, worked out before a cell is asked for. */
import type { Rectangle } from "./a1";
import { SheetsError } from "./errors";
import type { Source } from "./metadata";
import type { SheetsRead } from "./request";

export interface View extends Rectangle {
  readonly source: Source;
  /** The row with the names, from 0; undefined where columns go by their letters. */
  readonly header: number | undefined;
  /** Where the view ends in a grid of any length: a sheet that grew meanwhile is read further. */
  readonly end: number;
}

/** The most columns of a result. */
export const MAX_COLUMNS = 2_000;

const refused = (sentence: string) => new SheetsError("query", sentence);
const figure = (count: number): string => count.toLocaleString("en-US");

/** The header row of a source where the request names none. */
export const usualHeader = ({ kind, top }: Source): number | undefined => (kind === "range" ? undefined : top);

function headerOf({ headerRow }: SheetsRead, source: Source): number | undefined {
  if (headerRow === undefined) return usualHeader(source);
  return headerRow === 0 ? undefined : headerRow - 1;
}

export function viewOf(request: SheetsRead, source: Source): View {
  const { gridRows, gridColumns, footer } = source;
  const { cells, columns } = request;
  const header = headerOf(request, source);
  const outside = `The sheet has ${figure(gridRows)} rows and ${figure(gridColumns)} columns.`;
  if (header !== undefined && header >= gridRows) throw refused(`"headerRow" is below the sheet. ${outside}`);
  const asked = cells ?? source;
  const top = Math.max(asked.top, header === undefined ? 0 : header + 1);
  const bottom = Math.min(asked.bottom, gridRows) - (footer ? 1 : 0);
  const right = Math.min(asked.right, gridColumns);
  if (asked.top >= gridRows || asked.left >= right) throw refused(`"cells" is outside the sheet. ${outside}`);
  if (cells !== undefined && top >= bottom) {
    throw refused('"cells" has no row below the header row. "headerRow": 0 reads every row as one of values.');
  }
  const width = right - asked.left;
  if (width > MAX_COLUMNS && columns === undefined) {
    throw refused(
      `This sheet has ${figure(width)} columns, and a result shows at most ${figure(MAX_COLUMNS)}. Name some in "columns", or a rectangle in "cells".`,
    );
  }
  const end = source.kind === "sheet" ? (cells?.bottom ?? Number.POSITIVE_INFINITY) : bottom;
  return { source, header, end, top, left: asked.left, bottom: Math.max(top, bottom), right };
}
