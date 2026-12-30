/** One part of a result: its rows, every value of which was held against the bytes that are there before one is read. */
import { Reader } from "./codec";
import { IgniteError, unreadable } from "./errors";
import { type Cell, CODE, Moment, NULL, passOver, readCell } from "./values";

export interface Part {
  readonly rows: number;
  /** Whether another part follows. */
  readonly more: boolean;
  /** Why the rows end here, where a value behind them has no end that could be found. */
  readonly failure: IgniteError | undefined;
  /** Whether a value depends on the zone of the node. */
  readonly moments: boolean;
  /** The columns with a floating number that is none. */
  readonly noNumbers: ReadonlySet<number>;
  /** The code and the value of the first cell of a column that is not null. */
  first(column: number): { readonly code: number; readonly cell: Cell } | undefined;
  row(index: number): Cell[];
}

const FLOATS: ReadonlySet<number> = new Set([5, 6]);
const MOMENTS: ReadonlySet<number> = new Set([CODE.date, 33, 36]);
/** Reads the head of a part of at most `most` rows of `columns` values each, and passes over all of them once. */
export function readPart(reader: Reader, columns: number, most: number): Part {
  const { bytes } = reader;
  const rows = reader.count(columns);
  if (rows > most) throw unreadable();
  const starts: number[] = [];
  const firsts = new Map<number, number>();
  let moments = false;
  const noNumbers = new Set<number>();
  let failure: IgniteError | undefined;

  const cellAt = (at: number): Cell => {
    const from = new Reader(bytes);
    from.at = at;
    return readCell(from);
  };
  const look = (column: number): void => {
    const { at } = reader;
    const code = passOver(reader);
    if (code === NULL) return;
    if (!firsts.has(column)) firsts.set(column, at);
    if (MOMENTS.has(code)) moments = true;
    else if (FLOATS.has(code)) {
      if (!Number.isFinite(cellAt(at))) noNumbers.add(column);
    } else if (code === CODE.java) moments ||= cellAt(at) instanceof Moment;
  };

  try {
    for (let row = 0; row < rows; row += 1) {
      const start = reader.at;
      for (let column = 0; column < columns; column += 1) look(column);
      starts.push(start);
    }
  } catch (error) {
    // A code nobody knows ends the rows; anything else is no answer of the protocol.
    if (!(error instanceof IgniteError) || error.kind !== "query") throw error;
    failure = error;
  }
  const more = failure === undefined && reader.flag();
  if (failure === undefined) reader.end();
  return {
    rows: starts.length,
    more,
    failure,
    moments,
    noNumbers,
    first(column) {
      const at = firsts.get(column);
      return at === undefined ? undefined : { code: bytes[at]!, cell: cellAt(at) };
    },
    row(index) {
      const from = new Reader(bytes);
      from.at = starts[index]!;
      return Array.from({ length: columns }, () => readCell(from));
    },
  };
}
