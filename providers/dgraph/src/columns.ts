/**
 * The columns of an answer, whose nodes may each have members of their own: the name of the block where the text has
 * more than one, the id, then the other members in the order they are seen first. Those a later part brings stand
 * behind them. Fields asked for by `expand` come in another order from run to run, so they stand by their names.
 *
 * No column states a type: an alias may give one name to values of several predicates.
 */
import type { Column } from "@libredb/provider-sdk/calls";
import { uniqueFieldNames } from "@libredb/provider-sdk/rows";
import { DgraphError } from "./errors";

const MAX_COLUMNS = 1_000;
const TOO_MANY =
  "This answer has more than 1,000 different fields, the most this provider shows. Name the predicates to read in place of expand(_all_).";
const BLOCK = "block";

export interface ColumnsInput {
  /** Whether each row says which block it is of. */
  readonly ofBlocks: boolean;
  /** Whether the members stand by their names. */
  readonly sorted: boolean;
}

export class Columns {
  /** The place of each member's column. */
  private readonly places = new Map<string, number>();
  private readonly titles: string[] = [];

  constructor(private readonly input: ColumnsInput) {}

  /** The number of columns so far. */
  get count(): number {
    return this.titles.length;
  }

  /** The place of the column of the member `name`, which was added before. */
  placeOf(name: string): number {
    return this.places.get(name) as number;
  }

  /** Takes the names of the members of rows as they came, and answers the columns they bring. */
  add(names: Iterable<string>): readonly Column[] {
    const brought = [...new Set(names)].filter((name) => !this.places.has(name));
    const begin = this.titles.length;
    if (begin === 0 && this.input.ofBlocks) this.titles.push(BLOCK);
    const others = brought.filter((name) => name !== "uid");
    if (this.input.sorted) others.sort((left, right) => (left < right ? -1 : 1));
    const ordered = brought.length > others.length ? ["uid", ...others] : others;
    if (this.titles.length + ordered.length > MAX_COLUMNS) throw new DgraphError("byte-budget-refusal", TOO_MANY);
    // A member may be called as the column of the blocks is, or as one that was renamed for it.
    const unique = uniqueFieldNames([...this.titles, ...ordered]).slice(this.titles.length);
    for (const [at, name] of ordered.entries()) {
      this.places.set(name, this.titles.length);
      this.titles.push(unique[at] as string);
    }
    return this.titles.slice(begin).map((name) => ({ name }));
  }
}
