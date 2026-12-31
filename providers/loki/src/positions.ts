/**
 * The places a session holds so that "Load more" goes on where a result stopped. The server continues a read from a
 * time and not from a row's number, so the cursor behind the last row of each result is kept (cursor.ts), and the one
 * before it: Studio asks for a row more than it shows and begins the next page with that row.
 *
 * What is held is bounded in results and in bytes. A page that was let go is refused before anything is sent, since
 * rows counted from the start again would be other rows by then.
 */
import type { Cursor } from "./cursor";
import { LokiError } from "./errors";

/** A row the next page may begin with, and how it is read. */
export interface Mark {
  readonly row: number;
  readonly cursor: Cursor;
  /** Whether nothing stands behind it. */
  readonly ended: boolean;
}

export interface Position {
  readonly statement: string;
  readonly marks: readonly Mark[];
  /** How many lines the next request asks for. */
  readonly part: number;
}

export interface Positions {
  /** Holds `position` in the place of the one its result had. */
  keep(position: Position): void;
  /** The place of `statement` at row `offset`. */
  find(statement: string, offset: number): { readonly mark: Mark; readonly part: number };
  drop(statement: string): void;
}

const MAX_HELD = 4;
const MAX_BYTES = 8 * 1_048_576;
/** What a digest takes in memory. */
const KEY_BYTES = 100;
const NOT_HELD =
  "This page can no longer be continued, because the connection was opened again or other results took its place. Run the statement again.";

export function createPositions(): Positions {
  /** Newest first. */
  let held: readonly Position[] = [];
  const others = (statement: string) => held.filter((each) => each.statement !== statement);
  return {
    keep(position) {
      let bytes = 0;
      held = [position, ...others(position.statement)].slice(0, MAX_HELD).filter((each) => {
        for (const { cursor } of each.marks) bytes += cursor.seen.size * KEY_BYTES;
        // The newest stays whatever its size: it is what the user sees, and the server's own limit bounds one.
        return each === position || bytes <= MAX_BYTES;
      });
    },
    find(statement, offset) {
      const position = held.find((each) => each.statement === statement);
      const mark = position?.marks.find(({ row }) => row === offset);
      if (position === undefined || mark === undefined) throw new LokiError("offset-unsupported", NOT_HELD);
      return { mark, part: position.part };
    },
    drop(statement) {
      held = others(statement);
    },
  };
}
