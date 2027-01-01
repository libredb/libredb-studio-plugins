/**
 * The results a session holds so that "Load more" goes on where one stopped. A table may change while it is read, so
 * every page of a result is of the same reading. What is held is bounded in results and in memory; a page of a result
 * that was let go is refused before anything is sent, since rows counted from the start again may be other rows by then.
 */
import { IcebergError } from "./errors";
import type { Listing } from "./pages";

export interface Held {
  /** Holds what `statement` read, in the place of what it read before. */
  keep(statement: string, listing: Listing): void;
  find(statement: string): Listing;
  drop(statement: string): void;
}

const MAX_HELD = 4;
const MAX_WEIGHT = 8 * 1_048_576;
const NOT_HELD =
  "This page can no longer be continued, because the connection was opened again or other results took its place. Run the statement again.";

export function createHeld(): Held {
  /** Newest first. */
  let held: readonly (readonly [statement: string, listing: Listing])[] = [];
  const others = (statement: string) => held.filter(([each]) => each !== statement);
  return {
    keep(statement, listing) {
      let weight = 0;
      held = [[statement, listing] as const, ...others(statement)].slice(0, MAX_HELD).filter(([, each]) => {
        weight += each.weight;
        // The newest stays whatever its size: it is what the user sees, and one answer is bounded by itself.
        return each === listing || weight <= MAX_WEIGHT;
      });
    },
    find(statement) {
      const found = held.find(([each]) => each === statement);
      if (found === undefined) throw new IcebergError("offset-unsupported", NOT_HELD);
      return found[1];
    },
    drop(statement) {
      held = others(statement);
    },
  };
}
