/**
 * One read of a table: which columns, which rows and how many in one answer. A row is read one cell at a time and
 * counted as it is read, since the buffers of a wide row are outside the heap's own limit.
 */
import { encodedRowBytesWithin } from "@libredb/provider-sdk/calls";
import type { Column, Table, Value } from "mdb-reader";
import { ANSWER_BYTES, ANSWER_ROWS, ROW_BYTES } from "../limits";
import { type Condition, type ReadColumn, UNREAD } from "../messages";
import { testOf, type Test } from "./conditions";
import { ReaderFailure } from "./failure";
import { type Cell, cellOf, isReadable, typeOf } from "./values";

export interface RowsRequest {
  readonly columns: readonly string[] | null;
  readonly where: readonly Condition[];
  readonly offset: number;
  readonly limit: number | null;
}

export interface RowBatch {
  readonly rows: readonly (readonly Cell[])[];
  readonly done: boolean;
  readonly whole: boolean;
  readonly unread: number;
  readonly unmatched: number;
}

export interface TableRead {
  readonly columns: readonly ReadColumn[];
  readonly leftOut: readonly string[];
  next(): RowBatch;
}

/** The columns of a table by name. Of two with one name the first is the one that is read. */
export function columnsByName(columns: readonly Column[]): ReadonlyMap<string, Column> {
  const byName = new Map<string, Column>();
  for (const column of columns) {
    if (isReadable(column) && !byName.has(column.name)) byName.set(column.name, column);
  }
  return byName;
}

/** Which columns a table leaves out, by name. */
function leftOutOf(columns: readonly Column[]): readonly string[] {
  const read = new Set(columnsByName(columns).values());
  return columns.filter((column) => !read.has(column)).map(({ name }) => name);
}

/** A value that could not be read. */
const FAILED = Symbol("failed");

/** One record's cells by their place in the read columns, those of conditions among them. */
type Cells = (at: number) => Cell | typeof FAILED;

/** The types whose value the library reads out of the page again each time, however long it is. */
const LONG: readonly Column["type"][] = ["memo", "ole"];

/**
 * The cells of one record. Each is read once: the library changes the bytes of a Replication ID in its page as it reads
 * one, so a second read of it would be another value. A long value is not kept, since many of them do not fit.
 */
function cellsOf(read: (at: number) => Value, columns: readonly Column[]): Cells {
  const kept = new Map<number, Cell | typeof FAILED>();
  return (at) => {
    const known = kept.get(at);
    if (known !== undefined) return known;
    const { type } = columns[at]!;
    let cell: Cell | typeof FAILED;
    try {
      cell = cellOf(read(at), type);
    } catch (error) {
      if (error instanceof ReaderFailure && error.code !== "damaged") throw error;
      cell = FAILED;
    }
    if (!LONG.includes(type)) kept.set(at, cell);
    return cell;
  };
}

/** What the rows of a table are asked, each test with the place of its column. */
interface Matcher {
  readonly columns: readonly Column[];
  meets(cells: Cells): boolean;
  /** The cells that could not be read since this was last asked. */
  unmatched(): number;
}

function matcherOf(
  byName: ReadonlyMap<string, Column>,
  shown: readonly Column[],
  where: readonly Condition[],
): Matcher {
  const columns = [...shown];
  const tests = where.map((condition): readonly [number, Test] => {
    const column = byName.get(condition.column);
    if (column === undefined) throw new ReaderFailure("no-column");
    if (!columns.includes(column)) columns.push(column);
    return [columns.indexOf(column), testOf(column, condition)];
  });
  let failed = 0;
  return {
    columns,
    meets: (cells) =>
      tests.every(([at, test]) => {
        const cell = cells(at);
        if (cell !== FAILED) return test(cell);
        failed += 1;
        return false;
      }),
    unmatched() {
      const count = failed;
      failed = 0;
      return count;
    },
  };
}

function* matches(table: Table, { columns, meets }: Matcher, offset: number): Generator<Cells, void, undefined> {
  const names = columns.map(({ name }) => name);
  for (const read of table.records(names, offset)) {
    const cells = cellsOf(read, columns);
    if (meets(cells)) yield cells;
  }
}

/** The rows of a table that meet `where`, and the cells of conditions that could not be read. */
export function countRows(table: Table, where: readonly Condition[]): { count: number; unmatched: number } {
  const matcher = matcherOf(columnsByName(table.getColumns()), [], where);
  let count = 0;
  for (const _ of matches(table, matcher, 0)) count += 1;
  return { count, unmatched: matcher.unmatched() };
}

export function readRows(table: Table, request: RowsRequest, is97: boolean): TableRead {
  const all = table.getColumns();
  const byName = columnsByName(all);
  const { columns: asked, where, offset, limit } = request;
  const shown = (asked ?? [...byName.keys()]).map((name) => {
    const column = byName.get(name);
    if (column === undefined) throw new ReaderFailure("no-column");
    return column;
  });
  if (shown.length === 0) throw new ReaderFailure("nothing-to-read");
  const matcher = matcherOf(byName, shown, where);
  const passed = where.length === 0 ? 0 : offset;
  const found = matches(table, matcher, offset - passed);
  let toPass = passed;
  let left = limit ?? Number.POSITIVE_INFINITY;
  let whole = false;

  const rowOf = (cells: Cells): { row: Cell[]; bytes: number; unread: number } => {
    const row: Cell[] = [];
    let bytes = 0;
    let unread = 0;
    for (const at of shown.keys()) {
      const cell = cells(at);
      if (cell === FAILED) unread += 1;
      row.push(cell === FAILED ? UNREAD : cell);
      bytes += encodedRowBytesWithin([row[at]], ROW_BYTES - bytes);
      if (bytes > ROW_BYTES) throw new ReaderFailure("row-too-large");
    }
    return { row, bytes, unread };
  };

  return {
    columns: shown.map((column) => ({ name: column.name, type: typeOf(column, is97) })),
    leftOut: asked === null ? leftOutOf(all) : [],
    next() {
      const rows: Cell[][] = [];
      let bytes = 0;
      let unread = 0;
      while (left > 0 && rows.length < ANSWER_ROWS && bytes < ANSWER_BYTES) {
        const { value: cells, done } = found.next();
        if (done === true || cells === undefined) {
          whole = true;
          left = 0;
          break;
        }
        if (toPass > 0) {
          toPass -= 1;
          continue;
        }
        const read = rowOf(cells);
        rows.push(read.row);
        bytes += read.bytes;
        unread += read.unread;
        left -= 1;
      }
      return { rows, done: left === 0, whole, unread, unmatched: matcher.unmatched() };
    },
  };
}
