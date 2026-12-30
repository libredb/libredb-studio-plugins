/**
 * The package's own statements, whose results are read whole: those of the tree, the sources, the panels and the
 * cautions. What one of them answers is bounded, and so is what all of one call answer together.
 */
import { ExasolError, unreadable } from "./errors";
import type { Session } from "./session";
import { readersOf } from "./values";

const MIB = 1_048_576;
const MAX_RESULT_MIB = 16;
const MAX_CALL_MIB = 32;
/** What a cell takes once it is read, however few bytes the server sent for it. */
const CELL_BYTES = 8;

export type Row = readonly unknown[];
/** Answers all rows of `sql`, which has at most `most` rows. */
export type Read = (sql: string, most: number) => Promise<readonly Row[]>;

/** The statements of one call on `session`, one after another. */
export function readerOf(session: Pick<Session, "execute" | "rowsFrom" | "formats">): Read {
  let total = 0;
  return async (sql, most) => {
    const answer = await session.execute(sql, most);
    if (!("head" in answer) || answer.head.rows > most) throw unreadable();
    const { head } = answer;
    const readers = readersOf(head.columns, session.formats);
    const rows: Row[] = [];
    let bytes = 0;
    let { cells } = head;
    while (rows.length < head.rows) {
      if (cells.left === 0) cells = await session.rowsFrom(head, rows.length);
      while (cells.left > 0) {
        const size = cells.size() + readers.length * CELL_BYTES;
        bytes += size;
        total += size;
        if (bytes > MAX_RESULT_MIB * MIB || total > MAX_CALL_MIB * MIB) {
          throw new ExasolError("byte-budget-refusal", "The server's answer is larger than this call may take.");
        }
        rows.push(cells.take(readers));
      }
    }
    return rows;
  };
}

/** The one cell of a statement that answers one, such as a count. */
export async function readOne(read: Read, sql: string): Promise<unknown> {
  const [row] = await read(sql, 1);
  return row?.[0];
}
