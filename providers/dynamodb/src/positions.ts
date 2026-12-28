/**
 * The pages a session holds so that "Load more" goes on where a result stopped. The API continues a read from a key it
 * answered and not from a row's number, so the last page read of each result is kept, with the number of its first row
 * and the key behind it. What is held is bounded in results and in bytes; a page that was let go is refused before
 * anything is sent, since reading the table from its start again would be billed again.
 */
import type { JsonObject } from "./client";
import { DynamodbError } from "./errors";

/** One whole answer of the server and its place in a result. */
export interface Position {
  readonly statement: string;
  /** The number of its first item among the result's rows. */
  readonly from: number;
  readonly items: readonly JsonObject[];
  /** What the next request goes on from, undefined after the last page. */
  readonly next: unknown;
  /** The length of the answer's text. */
  readonly bytes: number;
}

export interface Positions {
  /** Holds `position` in the place of the one its result had. */
  keep(position: Position): void;
  /** The page of `statement`, where it holds row `offset` or ends before it. */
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
        (each) => each.statement === statement && each.from <= offset && offset <= each.from + each.items.length,
      );
      if (found === undefined) throw new DynamodbError("offset-unsupported", NOT_HELD);
      return found;
    },
    drop(statement) {
      held = others(statement);
    },
  };
}
