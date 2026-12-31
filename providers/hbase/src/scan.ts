/**
 * The reading of a scan or a get, one bounded request after another. Each goes on behind the last cell of the one before
 * by row, family and qualifier, so nothing of a reading is kept on the server.
 *
 * An answer may hold fewer cells than asked for while more follow. So a reading is over only where an answer brings no new
 * cell, or where the row behind the last one wanted was seen.
 *
 * `startrow` takes text alone. A row of other bytes is reached from its longest beginning that is text, with filters that
 * let the server go straight there (filters.ts). A request that then finds nothing has only seen the rows that begin with
 * that text, and the reading goes on behind them.
 */
import { type Cell, cellsIn } from "./answers";
import { textHead } from "./bytes";
import type { Send } from "./client";
import type { ColumnName, Range } from "./command";
import { HBaseError, isTooLarge, notHBase } from "./errors";
import {
  all,
  cellsBehind,
  cellsBehindInRow,
  cellsOf,
  type Place,
  rowAlone,
  rowsBefore,
  rowsFrom,
  seekTo,
} from "./filters";
import { fits, type ScanRequest } from "./requests";

/** The most cells and batches one request asks for, and the cells of a batch, which holds cells of one row. */
const MAX_CELLS = 10_000;
const MAX_BATCHES = 500;
const BATCH_CELLS = 20;

const TOO_LARGE =
  "The cells asked for are larger than 32 MiB together, the most one request may take. Name fewer columns or fewer VERSIONS.";
const ROW_TOO_LONG =
  "The row and the names of its columns are too long together for one address. Name fewer columns, or shorter ones.";
const TOO_LONG =
  "The next page starts behind a row or a column whose name is too long for one address. Give STARTROW yourself, or name the columns.";

/** The cells of one request, and how the reading goes on. */
export interface CellPart {
  readonly cells: readonly Cell[];
  /** The reading of the cells behind these, or undefined where there are none. */
  readonly next: CellReading | undefined;
}
/** Reads on, for about `count` cells. */
export type CellReading = (send: Send, count: number) => Promise<CellPart>;

/** What stays the same from the first request to the last. */
interface Reading {
  readonly table: string;
  readonly range: Range;
  readonly families: readonly string[];
  readonly filters: readonly Buffer[];
  readonly endRow: string | undefined;
  /** Whether the range is one row, as that of a get is. */
  readonly ofOneRow: boolean;
}

interface State {
  /** The row the next request begins at. */
  readonly at: Buffer;
  /** The last cell that was read, in the row `at`. */
  readonly last: Place | undefined;
  /** Whether more versions of that cell's column may follow, so that it is asked for once more. */
  readonly again: boolean;
  /** The time stamps read of that cell's column. */
  readonly told: ReadonlySet<number | string>;
  /** The rows begun so far. */
  readonly rows: number;
  /** Whether every batch of the last answer was full, so that a row may take many. */
  readonly wide: boolean;
  /** The most batches and cells of a batch, which an answer that was too large made fewer. */
  readonly batches: number;
  readonly batchCells: number;
}

const isText = (bytes: Buffer): boolean => textHead(bytes).length === bytes.length;

/** The named columns once each, without those whose whole family is named too. */
function columnsOf(columns: readonly ColumnName[]): readonly ColumnName[] {
  const whole = new Set(
    columns.flatMap(({ family, qualifier }) => (qualifier === undefined ? [family.toString("hex")] : [])),
  );
  const kept = new Map<string, ColumnName>();
  for (const column of columns) {
    const family = column.family.toString("hex");
    if (column.qualifier !== undefined && whole.has(family)) continue;
    kept.set(`${family}:${column.qualifier?.toString("hex") ?? "*"}`, column);
  }
  return [...kept.values()];
}

/** Forms the request `count` cells from `state` on, and says where rows go on once it finds none. */
function requestFrom(
  { table, range, families, filters, endRow, ofOneRow }: Reading,
  state: State,
  count: number,
): { readonly request: ScanRequest; readonly onward: Buffer | undefined } {
  const { at, last, again } = state;
  const { versions, time, most } = range;
  const head = textHead(at);
  const sought = head.length === at.length ? undefined : seekTo(at, range.stop);
  const place: Buffer[] = [];
  if (last !== undefined) place.push(ofOneRow ? cellsBehindInRow(last, again) : cellsBehind(last, again));
  else if (sought !== undefined && !ofOneRow) place.push(rowsFrom(at));
  const wanted = Math.min(count, state.batches);
  const rowsLeft = most === undefined || state.wide ? wanted : most - state.rows + 1;
  const request = {
    name: "scan",
    table,
    limit: Math.max(1, Math.min(wanted, rowsLeft)),
    batchSize: state.batchCells,
    ...(versions > 1 ? { versions } : {}),
    ...(time === undefined ? {} : { time }),
    ...(families.length === 0 ? {} : { families }),
    ...(head.length === 0 ? {} : { startRow: head.toString("utf8") }),
    ...(endRow === undefined ? {} : { endRow }),
  } as const;
  // Without the filter that seeks, the rows are the same and take longer to reach.
  for (const seek of [sought, undefined]) {
    const each = [...(seek === undefined ? [] : [seek.filter]), ...place, ...filters];
    const formed = each.length === 0 ? request : { ...request, filter: all(each) };
    if (fits(formed)) return { request: formed, onward: seek?.onward };
  }
  throw new HBaseError("query", ofOneRow ? ROW_TOO_LONG : TOO_LONG);
}

/** The place of `cell` against `last`: below zero before it, zero in its column. */
function compared(cell: Cell, last: Place): number {
  return (
    Buffer.compare(cell.row, last.row) ||
    Buffer.compare(cell.family, last.family) ||
    Buffer.compare(cell.qualifier, last.qualifier)
  );
}

/** Asks for the cells behind `state`, for fewer at once where they are too large. */
async function askFrom(reading: Reading, from: State, send: Send, count: number) {
  const fewest = reading.range.versions > 1 ? reading.range.versions + 1 : 1;
  let { batches, batchCells } = from;
  for (;;) {
    const { request, onward } = requestFrom(reading, { ...from, batches, batchCells }, count);
    const most = request.limit * request.batchSize;
    try {
      // oxlint-disable-next-line no-await-in-loop -- cells are asked for again only after they were too large.
      const cells = cellsIn((await send(request)).body, most);
      return { cells, state: { ...from, batches, batchCells, wide: cells.length === most }, onward };
    } catch (error) {
      if (!isTooLarge(error)) throw error;
      if (request.limit > 1) batches = Math.max(1, Math.floor(request.limit / 8));
      else if (batchCells > fewest) batchCells = Math.max(fewest, Math.floor(batchCells / 8));
      else throw new HBaseError("byte-budget-refusal", TOO_LARGE);
    }
  }
}

/** The cells of an answer that were not read before, up to the last row wanted, and the state behind them. */
function taken(cells: readonly Cell[], from: State, { start, stop, versions, most }: Range) {
  let { last, rows } = from;
  let told = new Set(from.told);
  const fresh: Cell[] = [];
  for (const cell of cells) {
    const order = last === undefined ? 1 : compared(cell, last);
    // A server that answers what it was not asked for would never come to an end.
    const mayRepeat = versions > 1 && (from.again || last !== from.last);
    if (order < 0 || (order === 0 && !mayRepeat)) throw notHBase();
    if (order === 0 && told.has(cell.timestamp)) continue;
    if (last === undefined || !cell.row.equals(last.row)) {
      const isMeant =
        Buffer.compare(cell.row, start) >= 0 && (stop === undefined || Buffer.compare(cell.row, stop) < 0);
      if (!isMeant) throw notHBase();
      if (rows === most) return { fresh, over: true, state: from };
      rows += 1;
    }
    if (order !== 0) told = new Set();
    told.add(cell.timestamp);
    last = cell;
    fresh.push(cell);
  }
  return { fresh, over: false, state: { ...from, at: last?.row ?? from.at, last, again: versions > 1, told, rows } };
}

const readFrom =
  (reading: Reading, from: State): CellReading =>
  async (send, count) => {
    const { range } = reading;
    const { cells, state, onward } = await askFrom(reading, from, send, count);
    const { fresh, over, state: behind } = taken(cells, state, range);
    if (over) return { cells: fresh, next: undefined };
    if (fresh.length > 0) return { cells: fresh, next: readFrom(reading, behind) };
    // Nothing but the versions that were read before: they take up a small answer alone, and cells may follow them.
    if (cells.length > 0) return { cells: [], next: readFrom(reading, { ...state, again: false }) };
    if (onward === undefined || (range.stop !== undefined && Buffer.compare(onward, range.stop) >= 0)) {
      return { cells: [], next: undefined };
    }
    return {
      cells: [],
      next: readFrom(reading, { ...state, at: onward, last: undefined, again: false, told: new Set() }),
    };
  };

/** The reading of `range` from its first cell. */
export function readCells(table: string, range: Range): CellReading {
  const { start, stop, versions } = range;
  // The server is asked for nothing where no row can be meant.
  if (stop !== undefined && Buffer.compare(start, stop) >= 0) return async () => ({ cells: [], next: undefined });
  const columns = columnsOf(range.columns);
  const bounded = stop !== undefined && !isText(stop);
  const batchCells = Math.max(BATCH_CELLS, versions > 1 ? versions + 1 : 1);
  const ofOneRow = stop?.equals(Buffer.concat([start, Buffer.alloc(1)])) === true;
  const reading: Reading = {
    table,
    range,
    families: [...new Set(columns.map(({ family }) => family.toString("utf8")))],
    // A family that is named is asked for by its name, and a filter only where a column of one is.
    filters: [
      ...(columns.some(({ qualifier }) => qualifier !== undefined) ? [cellsOf(columns)] : []),
      ...(bounded ? (ofOneRow ? rowAlone(start) : rowsBefore(stop)) : []),
    ],
    endRow: stop === undefined || bounded ? undefined : stop.toString("utf8"),
    ofOneRow,
  };
  return readFrom(reading, {
    at: start,
    last: undefined,
    again: false,
    told: new Set(),
    rows: 0,
    wide: false,
    batches: Math.min(MAX_BATCHES, Math.floor(MAX_CELLS / batchCells)),
    batchCells,
  });
}
