/**
 * Which rows the next request asks for. All that is left where one request may take it, since only that proves the end;
 * otherwise first the rows of the page, then as many as a request may take. Never a row past the grid, and always one
 * at least.
 */

/** The most cells of one request, the header row's among them. */
export const MAX_CELLS = 50_000;
/** The most requests of one run: 20 of the 60 a minute are left to others. */
export const MAX_REQUESTS = 40;
/** How many blocks without a value are read behind the last row that has one. */
export const MAX_EMPTY_BLOCKS = 3;

export interface Place {
  /** The first row not read yet. */
  readonly from: number;
  /** The end of what is read, not in it. */
  readonly bottom: number;
  /** The columns of a request. */
  readonly width: number;
  readonly hasHeader: boolean;
  /** The rows the page still wants, or undefined where it has no end. */
  readonly wanted: number | undefined;
  /** The most rows an answer had room for, once one was too large. */
  readonly most: number;
}

export function rowsToAsk({ from, bottom, width, hasHeader, wanted, most }: Place): number {
  const left = bottom - from;
  const fit = Math.max(1, Math.floor(MAX_CELLS / width) - (hasHeader ? 1 : 0));
  return Math.min(left, fit, most, left <= fit || wanted === undefined ? left : Math.max(1, wanted));
}

/** The rows to ask for instead of `asked` ones that made too large an answer; undefined where it was one already. */
export const fewerRows = (asked: number): number | undefined =>
  asked === 1 ? undefined : Math.max(1, Math.floor(asked / 8));
