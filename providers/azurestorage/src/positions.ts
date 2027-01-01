/**
 * The places a session holds so that "Load more" goes on where a result stopped. The services go on from a place they
 * answered and not from a row's number, so the last answer read of each result is kept, with the number of its first
 * row and the place behind it. What is held is bounded in results and in bytes; a place that was let go is refused
 * before anything is sent, since reading from the start again would be billed again.
 */
import { AzureError } from "./errors";

/** One whole answer of the server and its place in a result. */
export interface Position {
  readonly statement: string;
  /** The number of its first item among the result's rows. */
  readonly from: number;
  /** Its items, each as its JSON. */
  readonly items: readonly string[];
  /** What the next request goes on from, undefined after the last one. */
  readonly next: unknown;
  /** How many items each request of this result asks for. */
  readonly count: number;
  /** The length of the answer. */
  readonly bytes: number;
}

export interface Positions {
  /** Holds `position` in the place of the one its result had. */
  keep(position: Position): void;
  /** The answer of `statement` that holds row `offset` or ends before it. */
  find(statement: string, offset: number): Position;
  drop(statement: string): void;
}

const MAX_HELD = 4;
const MAX_BYTES = 8 * 1_048_576;
const NOT_HELD =
  "This page can no longer be continued, because the connection was opened again or other results took its place. Run the read again.";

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
      if (found === undefined) throw new AzureError("offset-unsupported", NOT_HELD);
      return found;
    },
    drop(statement) {
      held = others(statement);
    },
  };
}
