/**
 * The parts a session holds so that "Load more" goes on where a result stopped. The rows change while they are read,
 * so the last part of each result is kept, with the number of its first row and the reading that goes on behind it.
 * What is held is bounded in results and in memory; a page that was let go is refused before anything is sent, since
 * rows counted from the start again may be other rows by then.
 */
import { HBaseError } from "./errors";
import type { Held, Reading } from "./pages";

/** One part of a result and its place there. */
export interface Position {
  readonly statement: string;
  /** The number of its first row among the result's. */
  readonly from: number;
  readonly rows: readonly Held[];
  /** The reading of the rows behind them, undefined after the last part. */
  readonly next: Reading | undefined;
}

export interface Positions {
  /** Holds `position` in the place of the one its result had. */
  keep(position: Position): void;
  /** The part of `statement`, where it holds row `offset` or ends before it. */
  find(statement: string, offset: number): Position;
  drop(statement: string): void;
}

const MAX_HELD = 4;
const MAX_WEIGHT = 8 * 1_048_576;
const NOT_HELD =
  "This page can no longer be continued, because the connection was opened again or other results took its place. Run the statement again.";

const weightOf = ({ rows }: Position): number => rows.reduce((sum, { weight }) => sum + weight, 0);

export function createPositions(): Positions {
  /** Newest first. */
  let held: readonly Position[] = [];
  const others = (statement: string) => held.filter((each) => each.statement !== statement);
  return {
    keep(position) {
      let weight = 0;
      held = [position, ...others(position.statement)].slice(0, MAX_HELD).filter((each) => {
        weight += weightOf(each);
        // The newest stays whatever its size: it is what the user sees, and one answer is bounded by itself.
        return each === position || weight <= MAX_WEIGHT;
      });
    },
    find(statement, offset) {
      const found = held.find(
        (each) => each.statement === statement && each.from <= offset && offset <= each.from + each.rows.length,
      );
      if (found === undefined) throw new HBaseError("offset-unsupported", NOT_HELD);
      return found;
    },
    drop(statement) {
      held = others(statement);
    },
  };
}
