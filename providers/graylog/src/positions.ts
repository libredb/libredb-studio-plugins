/**
 * The places a session holds so that "Load more" goes on where a result stopped. The server continues a read from a
 * time and not from a row's number, so the cursor behind the last row of each result is kept (cursor.ts), and the one
 * before it: Studio asks for a row more than it shows and begins the next page with that row.
 *
 * What is held is bounded in results and in bytes. A page that was let go is refused before anything is sent, since
 * rows counted from the start again would be other rows by then.
 */
import type { Cursor } from "./cursor";
import { GraylogError } from "./errors";

/** A row the next page may begin with, and how it is read. */
export interface Mark {
  readonly row: number;
  readonly cursor: Cursor;
  /** Whether nothing stands behind it. */
  readonly ended: boolean;
}

export interface Range {
  /** In milliseconds. */
  readonly start: number;
  readonly end: number;
}

export interface Position {
  readonly statement: string;
  /** What the run reads, which a text with `since` does not tell. */
  readonly range: Range;
  /** Whether it took the place of a run of the same text over another range. */
  readonly replaced: boolean;
  /** The row of the page that said that more messages match than the written limit lets through. */
  readonly cutSaidAt?: number | undefined;
  readonly marks: readonly Mark[];
  /** How many messages fit the next request, by the size of those before. */
  readonly part: number;
}

export interface Positions {
  /** Holds `position` in the place of the one held for its text, and notes where that was another run's. */
  keep(position: Position): void;
  /** The place of `statement` at row `offset`. */
  find(statement: string, offset: number): Omit<Position, "statement" | "marks"> & { readonly mark: Mark };
  /** Lets go of the place held for `statement`, and answers whether it was of a run over another range. */
  drop(statement: string, range: Range): boolean;
}

const MAX_HELD = 4;
const MAX_BYTES = 8 * 1_048_576;
/** What the name of a message takes in memory. */
const KEY_BYTES = 100;
const NOT_HELD =
  "This page can no longer be continued, because the connection was opened again or other results took its place. Run the statement again.";

export function createPositions(): Positions {
  /** Newest first. */
  let held: readonly Position[] = [];
  const others = (statement: string) => held.filter((each) => each.statement !== statement);
  const replaces = (statement: string, { start, end }: Range): boolean => {
    const range = held.find((each) => each.statement === statement)?.range;
    return range !== undefined && (range.start !== start || range.end !== end);
  };
  return {
    keep(kept) {
      const position = { ...kept, replaced: kept.replaced || replaces(kept.statement, kept.range) };
      let bytes = 0;
      held = [position, ...others(position.statement)].slice(0, MAX_HELD).filter((each) => {
        for (const { cursor } of each.marks) bytes += cursor.seen.length * KEY_BYTES;
        // The newest stays whatever its size: it is what the user sees, and the most one request reads bounds one.
        return each === position || bytes <= MAX_BYTES;
      });
    },
    find(statement, offset) {
      const position = held.find((each) => each.statement === statement);
      const mark = position?.marks.find(({ row }) => row === offset);
      if (position === undefined || mark === undefined) throw new GraylogError("offset-unsupported", NOT_HELD);
      const { statement: _, marks: __, ...rest } = position;
      return { ...rest, mark };
    },
    drop(statement, range) {
      const replaced = replaces(statement, range);
      held = others(statement);
      return replaced;
    },
  };
}
