/**
 * The pages a session holds so that "Load more" goes on where a result stopped. The server continues a read from a
 * cursor's mark and not from a row's number, so the last part read of each result is kept, with the number of its first
 * row and the mark behind it. What is held is bounded in results and in bytes; a page that was let go is refused before
 * anything is sent, since rows counted from the start again would be other rows by then.
 */
import { SolrError } from "./errors";
import type { Found } from "./rows";

/** One whole answer of the server and its place in a result. */
export interface Position extends Found {
  readonly statement: string;
  /** The name of the collection's unique key. */
  readonly key: string;
  /** The number of its first document among the result's rows. */
  readonly from: number;
  /** The mark the next request goes on from, undefined after the last part. */
  readonly next: string | undefined;
  /** The most documents the next request asks for. */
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
        (each) => each.statement === statement && each.from <= offset && offset <= each.from + each.docs.length,
      );
      if (found === undefined) throw new SolrError("offset-unsupported", NOT_HELD);
      return found;
    },
    drop(statement) {
      held = others(statement);
    },
  };
}
