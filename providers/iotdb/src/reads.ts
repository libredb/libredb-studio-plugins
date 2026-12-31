/**
 * The package's own statements, whose results are read to their end: those of the tree, the sources, the panels and a
 * stop. What all of one call answer together is bounded.
 */
import { readBlock } from "./block";
import { connectionError, IotdbError, unreadable } from "./errors";
import type { Session } from "./session";
import { NOT_A_NUMBER, type Precision } from "./values";

const MAX_CALL_MIB = 64;
/** What a cell takes once it is read, however few bytes the server sent for it. */
const CELL_BYTES = 8;
/** More columns than any of these statements has, so no answer of a few bytes stands for cells without an end. */
const MAX_ANSWER_COLUMNS = 64;
const FETCH_ROWS = 10_000;
/** As many parts without a row as an answer may send in a row before the reading ends. */
const MAX_EMPTY_PARTS = 100;

const NEVER_ENDS = "The server answers one part after another without a row, so the reading was ended.";

export type Row = readonly unknown[];
export interface WholeAnswer {
  readonly columns: readonly string[];
  readonly rows: readonly Row[];
}

/** The statements of one call on one session, one after another. */
export interface Reader {
  /** All of `sql`, which has at most `most` rows. */
  whole(sql: string, most: number): Promise<WholeAnswer>;
  /** Hands on each row of `sql` as it comes, with the place of each column by its name, and keeps none. */
  each(sql: string, take: (row: Row, places: ReadonlyMap<string, number>) => void): Promise<void>;
}

/** Counts the parts without a row, and ends a reading that has too many of them. */
export function emptyParts(): (rows: number) => void {
  let empty = 0;
  return (rows) => {
    empty = rows === 0 ? empty + 1 : 0;
    if (empty === MAX_EMPTY_PARTS) throw connectionError(NEVER_ENDS);
  };
}

/** The length of a text or of bytes, and nought for any other cell. */
function lengthOf(cell: unknown): number {
  return typeof cell === "string" || cell instanceof Uint8Array ? cell.length : 0;
}

export function readerOf(session: Session, precision: Precision, timeoutMs: number): Reader {
  const asked = { fetchSize: FETCH_ROWS, timeoutMs };
  let total = 0;
  const count = (bytes: number): void => {
    total += bytes;
    if (total > MAX_CALL_MIB * 1_048_576) {
      throw new IotdbError(
        "byte-budget-refusal",
        `The server's answers are larger than ${MAX_CALL_MIB} MiB together, the most one call may take.`,
      );
    }
  };

  /** Reads the rows of `sql` and answers the names of its columns. */
  const read = async (
    sql: string,
    take: (row: Row, columns: readonly string[]) => void,
  ): Promise<readonly string[]> => {
    const answer = await session.statement(sql, asked);
    if (!("head" in answer)) throw unreadable();
    const { head } = answer;
    if (head.columns.length > MAX_ANSWER_COLUMNS) throw unreadable();
    const columns = head.columns.map(({ name }) => name);
    const counted = emptyParts();
    for (let part = head.first; ; part = await session.part(head, asked)) {
      let rows = 0;
      for (const bytes of part.blocks) {
        const block = readBlock(bytes, head.columns);
        // A value all rows share stands in the block once, and its cells are read all the same.
        count(Math.max(bytes.length, block.rows * head.columns.length * CELL_BYTES));
        rows += block.rows;
        for (let left = block.rows; left > 0; left -= 1) {
          take(
            block.next(precision).map((cell) => (cell === NOT_A_NUMBER ? null : cell)),
            columns,
          );
        }
      }
      if (!part.more) return columns;
      counted(rows);
    }
  };

  return {
    async whole(sql, most) {
      const rows: Row[] = [];
      const columns = await read(sql, (row) => {
        if (rows.length === most) {
          throw new IotdbError(
            "query",
            `The server answered more than ${most.toLocaleString("en-US")} rows, more than this package reads here.`,
          );
        }
        // A value all rows share stands in the block once, so what the cells come to counts and not their transfer.
        count(row.reduce((sum: number, cell) => sum + CELL_BYTES + lengthOf(cell), 0));
        rows.push(row);
      });
      return { columns, rows };
    },
    async each(sql, take) {
      let places: ReadonlyMap<string, number> | undefined;
      await read(sql, (row, columns) => {
        places ??= new Map(columns.map((name, at) => [name, at]));
        take(row, places);
      });
    },
  };
}

/** The one cell of a statement that answers one, such as a count. */
export async function readOne(read: Reader, sql: string): Promise<unknown> {
  const { rows } = await read.whole(sql, 1);
  return rows[0]?.[0];
}
