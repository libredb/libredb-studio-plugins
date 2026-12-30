/**
 * The package's own statements, whose results are read whole: those of the tree, the sources, the panels and a stop.
 * What one of them answers is bounded, and so is what all of one call answer together.
 */
import { IgniteError, unreadable } from "./errors";
import { readPart } from "./parts";
import type { Session } from "./session";
import type { Cell } from "./values";

const MIB = 1_048_576;
const MAX_RESULT_MIB = 16;
const MAX_CALL_MIB = 32;
/** The rows of one part, since a statement of the package's own has short ones. */
const PART_ROWS = 1_024;
/** What a cell takes once it is read, however few bytes the server sent for it. */
const CELL_BYTES = 8;
/** As many parts without a row as an answer may send one after another before the reading ends. */
export const MAX_EMPTY_PARTS = 100;

export type Row = readonly Cell[];
export interface WholeAnswer {
  readonly columns: readonly string[];
  readonly rows: readonly Row[];
}
/** Answers all of `sql`, which has at most `most` rows. */
export type Read = (sql: string, most: number) => Promise<WholeAnswer>;

/** The statements of one call on `session`, one after another. */
export function readerOf(session: Session): Read {
  let total = 0;
  return async (sql, most) => {
    const partRows = Math.min(PART_ROWS, most);
    const { cursor, columns, part: first } = await session.statement(sql, { partRows });
    const rows: Row[] = [];
    let bytes = 0;
    const take = (size: number): void => {
      bytes += size;
      total += size;
      if (bytes > MAX_RESULT_MIB * MIB || total > MAX_CALL_MIB * MIB) {
        throw new IgniteError("byte-budget-refusal", "The server's answer is larger than this call may take.");
      }
    };
    let empty = 0;
    for (let reader = first; ;) {
      const part = readPart(reader, columns.length, partRows);
      take(reader.bytes.length + part.rows * columns.length * CELL_BYTES);
      if (part.failure !== undefined) throw part.failure;
      empty = part.rows === 0 ? empty + 1 : 0;
      if (rows.length + part.rows > most || empty === MAX_EMPTY_PARTS) throw unreadable();
      // A decimal is written out with all its places, which may be far more than the bytes it came in.
      let counted = reader.bytes.length;
      for (let at = 0; at < part.rows; at += 1) {
        const row = part.row(at);
        const text = row.reduce<number>((size, cell) => size + (typeof cell === "string" ? cell.length : 0), 0);
        take(Math.max(0, text - counted));
        counted = Math.max(0, counted - text);
        rows.push(row);
      }
      if (!part.more) return { columns, rows };
      reader = await session.next(cursor);
    }
  };
}

/** The one cell of a statement that answers one, such as a count. */
export async function readOne(read: Read, sql: string): Promise<Cell | undefined> {
  const { rows } = await read(sql, 1);
  return rows[0]?.[0];
}
