/**
 * The pages a session holds so that "Load more" goes on where a result stopped. Salesforce sends at least 200 records
 * at once and continues a result from a place it named, not from a row's number, so the last batch of each result is
 * kept, with the number of its first row and the place behind it. What is held is bounded in results and in bytes. A
 * page that was let go is refused before anything is sent: without ORDER BY a second run may order its rows otherwise,
 * and it is a call of its own.
 */
import { SalesforceError } from "./errors";

/** One batch of Salesforce's and its place in a result. */
export interface Position {
  readonly statement: string;
  /** The number of its first record among the result's rows. */
  readonly from: number;
  /** The records as they were sent. */
  readonly records: readonly string[];
  /** The place of the records behind them, undefined after the last. */
  readonly next: string | undefined;
  /** The length of the answer's text in UTF-8. */
  readonly bytes: number;
}

export interface Positions {
  /** Holds `position` in the place of the one its result had. */
  keep(position: Position): void;
  /** The batch of `statement`, where it holds row `offset` or ends before it. */
  find(statement: string, offset: number): Position;
  drop(statement: string): void;
}

const MAX_HELD = 4;
const MAX_BYTES = 8 * 1_048_576;
const NOT_HELD =
  "This page can no longer be continued, because the connection was opened again, or another page or other results took its place. Run the statement again.";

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
        (each) => each.statement === statement && each.from <= offset && offset <= each.from + each.records.length,
      );
      if (found === undefined) throw new SalesforceError("offset-unsupported", NOT_HELD);
      return found;
    },
    drop(statement) {
      held = others(statement);
    },
  };
}
