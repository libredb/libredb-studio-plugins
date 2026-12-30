/**
 * The parts a session holds so that "Load more" goes on where a result stopped. The server continues a read from a
 * bookmark or a key and not from a row's number, so the last part read of each result is kept, with the number of its
 * first row and the place behind it. What is held is bounded in results and in bytes; a page that was let go is refused
 * before anything is sent, since rows counted from the start again would be other rows by then.
 */
import type { JsonObject } from "./answer";
import type { Cursor } from "./cursors";
import { CouchdbError } from "./errors";

/** One whole answer of the server and its place in a result. */
export interface Position {
  readonly statement: string;
  /** The number of its first row among the result's. */
  readonly from: number;
  readonly rows: readonly JsonObject[];
  /** Where the next request starts, undefined after the last part. */
  readonly next: Cursor | undefined;
  /** The most rows the next request asks for: fewer behind a part that was too large. */
  readonly most: number;
  /** The length of the answer's text. */
  readonly bytes: number;
}

export interface Positions {
  /** Holds `position` in the place of the one its result had. */
  keep(position: Position): void;
  /** The part of `statement`, where it holds row `offset` or ends before it. */
  find(statement: string, offset: number): Position;
  drop(statement: string): void;
}

const MAX_HELD = 4;
const MAX_BYTES = 8 * 1_048_576;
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
        bytes += each.bytes;
        // The newest stays whatever its size: it is what the user sees, and one answer is bounded by itself.
        return each === position || bytes <= MAX_BYTES;
      });
    },
    find(statement, offset) {
      const found = held.find(
        (each) => each.statement === statement && each.from <= offset && offset <= each.from + each.rows.length,
      );
      if (found === undefined) throw new CouchdbError("offset-unsupported", NOT_HELD);
      return found;
    },
    drop(statement) {
      held = others(statement);
    },
  };
}
