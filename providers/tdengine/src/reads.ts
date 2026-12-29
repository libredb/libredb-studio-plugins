/**
 * The package's own statements, whose results are read whole: those of the tree, the sources, the panels and a stop.
 * What one of them answers is bounded, and so is what all of one call answer together.
 */
import { readBlock } from "./block";
import { TdengineError, unreadable } from "./errors";
import type { Session } from "./session";
import { NOT_A_NUMBER } from "./values";

const MIB = 1_048_576;
const MAX_RESULT_MIB = 16;
const MAX_CALL_MIB = 32;
/** What a cell takes once it is read, however few bytes the server sent for it. */
const CELL_BYTES = 8;
/** As many blocks without a row as an answer may send in a row before the reading ends. */
export const MAX_EMPTY_BLOCKS = 100;

export type Row = readonly unknown[];
export interface WholeAnswer {
  readonly columns: readonly string[];
  readonly rows: readonly Row[];
}
/** Answers all of `sql`, which has at most `most` rows. */
export type Read = (sql: string, most: number) => Promise<WholeAnswer>;

/** The length of a text or of bytes, and nought for any other cell. */
function lengthOf(cell: unknown): number {
  return typeof cell === "string" || cell instanceof Uint8Array ? cell.length : 0;
}

/** The statements of one call on `session`, one after another. */
export function readerOf(session: Session): Read {
  let total = 0;
  return async (sql, most) => {
    const answer = await session.statement(sql);
    if (!("head" in answer)) throw unreadable();
    const rows: Row[] = [];
    let bytes = 0;
    let empty = 0;
    const take = (size: number): void => {
      bytes += size;
      total += size;
      if (bytes > MAX_RESULT_MIB * MIB || total > MAX_CALL_MIB * MIB) {
        throw new TdengineError("byte-budget-refusal", "The server's answer is larger than this call may take.");
      }
    };
    for (;;) {
      const block = await session.block(answer.head);
      if (block === undefined) return { columns: answer.head.columns.map(({ name }) => name), rows };
      const read = readBlock(block, answer.head.columns);
      take(block.length + read.rows * answer.head.columns.length * CELL_BYTES);
      empty = read.rows === 0 ? empty + 1 : 0;
      if (rows.length + read.rows > most || empty === MAX_EMPTY_BLOCKS) throw unreadable();
      // Many cells may point at the same bytes, so what they come to past the block's own length counts too.
      let spare = block.length;
      for (let index = 0; index < read.rows; index += 1) {
        const row = read.row(index).map((cell) => (cell === NOT_A_NUMBER ? null : cell));
        spare -= row.reduce((sum: number, cell) => sum + lengthOf(cell), 0);
        if (spare < 0) {
          take(-spare);
          spare = 0;
        }
        rows.push(row);
      }
    }
  };
}

/** The one cell of a statement that answers one, such as a count. */
export async function readOne(read: Read, sql: string): Promise<unknown> {
  const { rows } = await read(sql, 1);
  return rows[0]?.[0];
}
