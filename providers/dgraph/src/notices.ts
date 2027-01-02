/** What a result says of itself beside its rows. */
import { jsonOf, memberOf } from "./answer";
import { MOST_ORDERED } from "./members";
import { shownName } from "./names";

export const CUT_AT_1000 =
  "Dgraph gives at most 1,000 nodes to an ordered block that has no first, also where it then counts them or leaves some out, and this query reached that number, so there may be more. Add first: to the block.";

/** With a `first`, or behind another function, Dgraph keeps to the offset. */
export const OFFSET_OF_HAS =
  "Dgraph is sure to keep to the offset of a block of has() only beside a first. Without one the block can give all of its nodes, or none. Add first: to the block.";

/**
 * Whether Dgraph says that it read one predicate of exactly as many nodes as it gives to an ordered block. It is all
 * that tells where the nodes were cut and then counted, joined or left out.
 */
export function readAThousand(extensions: string | undefined): boolean {
  if (extensions === undefined) return false;
  const read = memberOf(memberOf(jsonOf(extensions), "metrics"), "num_uids");
  if (typeof read !== "object" || read === null) return false;
  return Object.entries(read).some(([name, count]) => name !== "_total" && count === MOST_ORDERED);
}

/** How many names a warning tells. */
const MAX_TOLD = 5;

/**
 * The warning about names Dgraph does not know for this user. It answers alike for a name that nothing declares and for
 * one the user may not read, but not in a filter: that finds nothing by the first, and is left out with the second.
 */
export function unknownNames(names: readonly string[]): string {
  const told = names.slice(0, MAX_TOLD).map(shownName).join(", ");
  const more = names.length > MAX_TOLD ? ` and ${names.length - MAX_TOLD} more` : "";
  const [which, them] = names.length === 1 ? ["predicate", "it"] : ["predicates", "them"];
  return `Dgraph knows no ${which} ${told}${more} for this user. It answers no value of ${them}, a filter by ${them} finds nothing or is left out, and an order by ${them} is left out, so there may be fewer rows, or more, than the query says.`;
}
